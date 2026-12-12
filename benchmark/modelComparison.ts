import { FSRS } from "../src/algorithm/fsrs";
import { clampFsrs7Weights, FSRS7_DEFAULT_WEIGHTS } from "../src/algorithm/fsrs7";
import type { WeightModel, WeightTrainer } from "../src/services/FsrsOptimizationService";
import { trainingHistories } from "./compiledTrainer";
import type { ReviewRecord, UserData } from "./loadDataset";
import {
  cardsOf,
  chronological,
  replayFsrs6Cards,
  replayFsrs7Cards,
  type IndexedReview,
  type PredictionRecord,
  type ReplayWindow,
} from "./replayEngine";
import { timeSeriesSplit, type SplitFold } from "./timeSeriesSplit";
import { DEFAULT_TRAIN_EVAL_OPTIONS, trainInHouseFsrs6 } from "./trainAndEval";

export type ModelChoice = WeightModel | "both";
export type TrainerChoice = "wasm" | "ts";
export type WeightSet = "default" | "trained";

export interface SeriesSpec {
  model: WeightModel;
  weights: WeightSet;
  /** Same-day reviews scored too; otherwise only reviews a study day or more after the previous one. */
  allReviews: boolean;
}

export interface ModelTiming {
  replayMs: number;
  reviewsStepped: number;
  trainMs: number;
}

export interface UserOutcome {
  series: Map<string, { spec: SeriesSpec; predictions: PredictionRecord[] }>;
  timing: Map<WeightModel, ModelTiming>;
  foldsTrained: number;
  foldSkips: string[];
}

export interface CompareOptions {
  models: WeightModel[];
  includeSameDay: boolean;
}

export interface TrainCompareOptions extends CompareOptions {
  kfold: number;
  trainFraction: number;
  minTrainReviews: number;
  trainer: TrainerChoice;
  compiled: WeightTrainer | null;
}

export function modelsOf(choice: ModelChoice): WeightModel[] {
  return choice === "both" ? ["fsrs-6", "fsrs-7"] : [choice];
}

export function seriesId(spec: SeriesSpec): string {
  return `${spec.model}/${spec.weights}${spec.allReviews ? "/all" : ""}`;
}

export function seriesLabel(spec: SeriesSpec): string {
  const name = spec.model === "fsrs-6" ? "FSRS-6" : "FSRS-7";
  return `${name} ${spec.weights}${spec.allReviews ? ", all reviews" : ""}`;
}

/** FSRS-7 gets an all-reviews series with --include-same-day; FSRS-6 only when it runs alone, as before. */
function scoresAllReviews(model: WeightModel, opts: CompareOptions): boolean {
  return opts.includeSameDay && (model === "fsrs-7" || opts.models.length === 1);
}

function newOutcome(): UserOutcome {
  return { series: new Map(), timing: new Map(), foldsTrained: 0, foldSkips: [] };
}

function timingOf(outcome: UserOutcome, model: WeightModel): ModelTiming {
  let timing = outcome.timing.get(model);
  if (!timing) outcome.timing.set(model, (timing = { replayMs: 0, reviewsStepped: 0, trainMs: 0 }));
  return timing;
}

function append(outcome: UserOutcome, spec: SeriesSpec, predictions: PredictionRecord[]): void {
  const id = seriesId(spec);
  const entry = outcome.series.get(id);
  if (entry) entry.predictions.push(...predictions);
  else outcome.series.set(id, { spec, predictions });
}

function replay(
  model: WeightModel,
  weights: readonly number[] | null,
  cards: readonly IndexedReview[][],
  window: ReplayWindow
): PredictionRecord[] {
  if (model === "fsrs-7") return replayFsrs7Cards(cards, weights ?? FSRS7_DEFAULT_WEIGHTS, window);
  const fsrs = new FSRS({ profile: "STANDARD", requestRetention: 0.9, ...(weights ? { weights: [...weights] } : {}) });
  return replayFsrs6Cards(cards, fsrs, window);
}

/** Replays `model` over `cards`, scoring [from, to), and files the predictions under their series. */
function replayInto(
  outcome: UserOutcome,
  model: WeightModel,
  weightSet: WeightSet,
  weights: readonly number[] | null,
  cards: readonly IndexedReview[][],
  fold: { from: number; to: number; stepped: number },
  opts: CompareOptions
): void {
  const allReviews = scoresAllReviews(model, opts);
  const start = performance.now();
  const predictions = replay(model, weights, cards, { from: fold.from, to: fold.to, includeSameDay: allReviews });
  const timing = timingOf(outcome, model);
  timing.replayMs += performance.now() - start;
  timing.reviewsStepped += fold.stepped;
  append(outcome, { model, weights: weightSet, allReviews: false }, allReviews ? predictions.filter((p) => !p.sameDay) : predictions);
  if (allReviews) append(outcome, { model, weights: weightSet, allReviews: true }, predictions);
}

/** Both models must score exactly the same reviews; anything else is a harness bug. */
function assertAligned(outcome: UserOutcome, opts: CompareOptions, weightSet: WeightSet): void {
  if (opts.models.length < 2) return;
  const counts = opts.models.map(
    (model) => outcome.series.get(seriesId({ model, weights: weightSet, allReviews: false }))?.predictions.length ?? 0
  );
  if (counts.some((n) => n !== counts[0])) {
    throw new Error(`models scored different reviews (${weightSet}): ${counts.join(" vs ")}`);
  }
}

/** Every selected model with its default weights over all of a user's reviews. */
export function evaluateDefaults(user: UserData, opts: CompareOptions): UserOutcome {
  const sorted = chronological(user.reviews);
  const cards = cardsOf(sorted);
  const outcome = newOutcome();
  const fold = { from: 0, to: sorted.length, stepped: sorted.length };
  for (const model of opts.models) replayInto(outcome, model, "default", null, cards, fold, opts);
  assertAligned(outcome, opts, "default");
  return outcome;
}

async function trainModel(
  model: WeightModel,
  sorted: readonly ReviewRecord[],
  end: number,
  userId: number,
  opts: TrainCompareOptions
): Promise<number[]> {
  if (model === "fsrs-6" && opts.trainer === "ts") {
    const result = await trainInHouseFsrs6(sorted.slice(0, end), userId, {
      trainBatchCards: DEFAULT_TRAIN_EVAL_OPTIONS.trainBatchCards,
      minTrainReviews: opts.minTrainReviews,
    });
    if (!result.ok) throw new Error(result.reason ?? "in-house optimiser declined");
    return result.weights;
  }
  if (!opts.compiled) throw new Error("compiled trainer not loaded");
  const { weights } = await opts.compiled.train(trainingHistories(sorted, end, model), undefined, undefined, model);
  return model === "fsrs-7" ? clampFsrs7Weights(weights) : weights;
}

function foldsFor(n: number, opts: TrainCompareOptions): SplitFold[] {
  if (opts.kfold >= 2) return timeSeriesSplit(n, opts.kfold);
  return [{ index: 0, trainEnd: Math.floor(n * opts.trainFraction), testEnd: n }];
}

/**
 * Per fold: trains each model on the earlier reviews, then replays the card histories up to the fold's end with
 * default and trained weights, scoring only the later reviews.
 */
export async function trainAndEvaluate(user: UserData, opts: TrainCompareOptions): Promise<UserOutcome> {
  const sorted = chronological(user.reviews);
  const outcome = newOutcome();
  for (const fold of foldsFor(sorted.length, opts)) {
    if (fold.trainEnd < opts.minTrainReviews || fold.testEnd <= fold.trainEnd) {
      outcome.foldSkips.push("too few training reviews");
      continue;
    }
    const trained = new Map<WeightModel, number[]>();
    let failure: string | null = null;
    for (const model of opts.models) {
      const start = performance.now();
      try {
        trained.set(model, await trainModel(model, sorted, fold.trainEnd, user.userId, opts));
      } catch (err) {
        failure = `${model} training failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      timingOf(outcome, model).trainMs += performance.now() - start;
      if (failure) break;
    }
    if (failure) {
      outcome.foldSkips.push(failure);
      continue;
    }
    const cards = cardsOf(sorted, fold.testEnd);
    const window = { from: fold.trainEnd, to: fold.testEnd, stepped: fold.testEnd };
    for (const model of opts.models) {
      replayInto(outcome, model, "default", null, cards, window, opts);
      replayInto(outcome, model, "trained", trained.get(model) ?? null, cards, window, opts);
    }
    outcome.foldsTrained += 1;
  }
  assertAligned(outcome, opts, "default");
  assertAligned(outcome, opts, "trained");
  return outcome;
}
