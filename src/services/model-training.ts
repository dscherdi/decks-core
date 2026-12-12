import type { IDatabaseService, ILogger } from "../database/DatabaseService.interface";
import type { TrainingResult } from "../algorithm/fsrs-optimizer";
import { FSRS6_WEIGHTS_VERSION, FSRS7_SET_VERSION, usableTrainedWeights } from "../algorithm/fsrs-weights";
import { activeModelSets, deckModel, type DeckModel } from "../algorithm/deck-model";
import { validateFsrs7Weights } from "../algorithm/fsrs7";
import type { MemoryReview } from "../algorithm/fsrs7-memory";
import { scoreModels, type ModelScores, type ScoredModel } from "../algorithm/model-comparison";
import { FsrsOptimizationService, type WeightModel, type WeightTrainer } from "./FsrsOptimizationService";
import { allMemoryReviews } from "./memory-history";

/** A new set must predict at least this much better than the one in use to be offered. */
export const MIN_MODEL_GAIN = 0.001;

/** Scores candidates on the same histories; the app runs it off the main thread. */
export type ModelScorer = (
  histories: MemoryReview[][],
  candidates: ScoredModel[],
  nextDayStartsAt: number
) => Promise<ModelScores>;

export interface TrainedModel {
  result: TrainingResult;
  /** Log loss on the reviews every candidate was scored on. */
  logLoss: number;
}

/** Both models trained on the same history and scored against the weights in use. */
export interface ModelChoice {
  reviews: number;
  cards: number;
  /** Reviews the scores cover: those a study day or more after the previous one. */
  scoredReviews: number;
  durationMs: number;
  current: { model: WeightModel; trained: boolean; logLoss: number };
  fsrs6: TrainedModel;
  /** Null without a compiled trainer, which FSRS-7 needs. */
  fsrs7: TrainedModel | null;
  /** The model to apply when it beats the weights in use by MIN_MODEL_GAIN: FSRS-7, or FSRS-6 without a compiled trainer. */
  best: WeightModel | null;
}

export interface ModelTrainingOptions {
  nextDayStartsAt: number;
  /** 0–1 over both runs and the scoring. */
  onProgress?: (fraction: number) => void;
  scorer?: ModelScorer;
  logger?: ILogger;
}

/** The weights Trained decks schedule with now. */
export async function currentModel(db: IDatabaseService): Promise<DeckModel> {
  return deckModel("TRAINED", await activeModelSets(db));
}

const inlineScorer: ModelScorer = (histories, candidates, nextDayStartsAt) =>
  Promise.resolve().then(() => scoreModels(histories, candidates, nextDayStartsAt));

/**
 * Trains FSRS-6 and, with a compiled trainer, FSRS-7 on the whole review history, then scores both and the weights
 * in use on the same reviews. Too short a history leaves `fsrs6.result.ok` false and nothing scored.
 */
export async function trainModels(
  db: IDatabaseService,
  trainer: WeightTrainer | undefined,
  options: ModelTrainingOptions
): Promise<ModelChoice> {
  const start = Date.now();
  const progress = (from: number, to: number) => (step: number, total: number) =>
    options.onProgress?.(from + (to - from) * (total > 0 ? step / total : 0));
  const current = await currentModel(db);
  const service = new FsrsOptimizationService(db, options.logger, trainer, options.nextDayStartsAt);
  const fsrs6Start = usableTrainedWeights(await db.getActiveTrainedWeightSet());
  const sixTo = trainer ? 0.45 : 0.9;
  const six = progress(0, sixTo);
  const fsrs6 = await service.run((p) => six(p.step, p.totalSteps), fsrs6Start ? { initial: fsrs6Start } : undefined, "fsrs-6");
  const base = { reviews: fsrs6.reviewsTrained, cards: fsrs6.cardsTrained };
  const failed = (result: TrainingResult): ModelChoice => ({
    ...base,
    scoredReviews: 0,
    durationMs: Date.now() - start,
    current: { model: current.model, trained: current.trained, logLoss: Number.NaN },
    fsrs6: { result, logLoss: Number.NaN },
    fsrs7: null,
    best: null,
  });
  if (!fsrs6.ok) return failed(fsrs6);

  let fsrs7: TrainingResult | null = null;
  if (trainer) {
    const seven = progress(sixTo, 0.9);
    const inUse = await db.getActiveTrainedWeightSet(FSRS7_SET_VERSION);
    const initial = inUse && validateFsrs7Weights(inUse.weights) ? { initial: inUse.weights } : undefined;
    fsrs7 = await service.run((p) => seven(p.step, p.totalSteps), initial, "fsrs-7");
    if (!fsrs7.ok) fsrs7 = null;
  }

  const candidates: ScoredModel[] = [
    { model: current.model, weights: current.weights },
    { model: "fsrs-6", weights: fsrs6.weights },
  ];
  if (fsrs7) candidates.push({ model: "fsrs-7", weights: fsrs7.weights });
  const histories = [...(await allMemoryReviews(db)).values()];
  const scores = await (options.scorer ?? inlineScorer)(histories, candidates, options.nextDayStartsAt);
  options.onProgress?.(1);

  const [currentLoss, loss6, loss7] = scores.logLosses;
  const fits = (loss: number) => Number.isFinite(loss) && loss < currentLoss * (1 - MIN_MODEL_GAIN);
  // FSRS-6 is trained alongside for older builds; it is offered only where FSRS-7 can't be trained.
  const best: WeightModel | null = fsrs7 ? (fits(loss7) ? "fsrs-7" : null) : current.model === "fsrs-6" && fits(loss6) ? "fsrs-6" : null;
  return {
    ...base,
    scoredReviews: scores.reviews,
    durationMs: Date.now() - start,
    current: { model: current.model, trained: current.trained, logLoss: currentLoss },
    fsrs6: { result: fsrs6, logLoss: loss6 },
    fsrs7: fsrs7 ? { result: fsrs7, logLoss: loss7 } : null,
    best,
  };
}

/** Saves the new sets, scored against the weights in use; FSRS-7's takes over, and older builds keep FSRS-6's. */
export async function applyModelChoice(db: IDatabaseService, choice: ModelChoice): Promise<void> {
  const trainedAt = new Date().toISOString();
  const save = (model: TrainedModel, weightsVersion: string) =>
    db.saveTrainedWeightSet({
      weights: model.result.weights,
      trainedAt,
      reviewsTrained: model.result.reviewsTrained,
      cardsTrained: model.result.cardsTrained,
      beforeLogLoss: Number.isFinite(choice.current.logLoss) ? choice.current.logLoss : null,
      afterLogLoss: Number.isFinite(model.logLoss) ? model.logLoss : null,
      steps: model.result.steps,
      durationMs: model.result.durationMs,
      weightsVersion,
    });
  await save(choice.fsrs6, FSRS6_WEIGHTS_VERSION);
  if (choice.fsrs7) await save(choice.fsrs7, FSRS7_SET_VERSION);
}
