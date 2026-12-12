import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { WeightModel } from "../src/services/FsrsOptimizationService";
import { loadCompiledTrainer } from "./compiledTrainer";
import { discoverUsers, loadUser, type UserData } from "./loadDataset";
import {
  StreamingMetrics,
  PerUserMetricsAggregator,
  logLossOf,
  type BenchmarkMetrics,
  type PerUserAggregateMetrics,
} from "./metrics";
import {
  evaluateDefaults,
  modelsOf,
  seriesId,
  seriesLabel,
  trainAndEvaluate,
  type ModelChoice,
  type SeriesSpec,
  type TrainerChoice,
  type UserOutcome,
  type WeightSet,
} from "./modelComparison";
import type { PredictionRecord } from "./replayEngine";
import { DEFAULT_TRAIN_EVAL_OPTIONS } from "./trainAndEval";

export interface RunOptions {
  model: ModelChoice;
  includeSameDay: boolean;
  train: boolean;
  trainer: TrainerChoice;
  kfold: number;
  trainFraction?: number;
  minTrainReviews?: number;
  /** Where to write the JSON result; nothing is written when absent. */
  outPath?: string;
  log?: (line: string) => void;
}

export interface DatasetRunOptions extends RunOptions {
  dataPath: string;
  users: number | "all";
}

export interface SeriesReport extends SeriesSpec {
  id: string;
  label: string;
  /** All of the series' predictions pooled. */
  metrics: BenchmarkMetrics;
  /** Metrics per user, averaged weighted by each user's prediction count. */
  perUser: PerUserAggregateMetrics;
}

/** Share of users where `candidate` has the lower log loss than `baseline` on the same reviews. */
export interface WinRate {
  candidate: string;
  baseline: string;
  users: number;
  wins: number;
  ties: number;
  rate: number;
}

export interface Spread {
  mean: number;
  median: number;
  max: number;
}

export interface ModelTimingReport {
  replayMs: number;
  reviewsStepped: number;
  msPer100kReviews: number;
  /** Users with at least one trained fold. */
  trainedUsers?: number;
  /** All of a user's folds together. */
  trainMsPerUser?: Spread;
}

export interface RunResult {
  options: {
    model: ModelChoice;
    includeSameDay: boolean;
    train: boolean;
    trainer?: TrainerChoice;
    kfold?: number;
    trainFraction?: number;
    minTrainReviews?: number;
    dataPath?: string;
    users?: number | "all";
  };
  compiledTrainer?: "simd" | "baseline";
  usersProcessed: number;
  usersTrained?: number;
  foldsTrained?: number;
  foldSkips?: Record<string, number>;
  reviews: number;
  /** Gaps after a card's first review, and how many of them came from elapsed_seconds. */
  gaps: { total: number; withSeconds: number };
  series: SeriesReport[];
  winRates: WinRate[];
  timing: Partial<Record<WeightModel, ModelTimingReport>>;
  defaultWeights: Record<WeightModel, string>;
  durationMs: number;
}

class SeriesTally {
  private readonly stream = new StreamingMetrics();
  private readonly perUser = new PerUserMetricsAggregator();
  readonly userLogLoss = new Map<number, number>();

  constructor(readonly spec: SeriesSpec) {}

  add(userId: number, predictions: PredictionRecord[]): void {
    if (predictions.length === 0) return;
    this.stream.addMany(predictions);
    this.perUser.add(userId, predictions);
    this.userLogLoss.set(userId, logLossOf(predictions));
  }

  report(): SeriesReport {
    return {
      ...this.spec,
      id: seriesId(this.spec),
      label: seriesLabel(this.spec),
      metrics: this.stream.finalize(),
      perUser: this.perUser.finalize(),
    };
  }
}

function seriesOrder(spec: SeriesSpec): number {
  return (spec.allReviews ? 4 : 0) + (spec.model === "fsrs-7" ? 2 : 0) + (spec.weights === "trained" ? 1 : 0);
}

function winRate(candidate: SeriesTally | undefined, baseline: SeriesTally | undefined): WinRate | null {
  if (!candidate || !baseline) return null;
  let users = 0;
  let wins = 0;
  let ties = 0;
  for (const [userId, loss] of candidate.userLogLoss) {
    const other = baseline.userLogLoss.get(userId);
    if (other === undefined || !Number.isFinite(loss) || !Number.isFinite(other)) continue;
    users += 1;
    if (loss < other) wins += 1;
    else if (loss === other) ties += 1;
  }
  return {
    candidate: seriesId(candidate.spec),
    baseline: seriesId(baseline.spec),
    users,
    wins,
    ties,
    rate: users > 0 ? wins / users : Number.NaN,
  };
}

function spread(values: number[]): Spread | undefined {
  if (values.length === 0) return undefined;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    mean: sorted.reduce((sum, v) => sum + v, 0) / sorted.length,
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    max: sorted[sorted.length - 1],
  };
}

/** Runs the comparison over any source of users; the dataset run and the smoke test share it. */
export async function runOnUsers(
  users: AsyncIterable<UserData> | Iterable<UserData>,
  total: number,
  opts: RunOptions
): Promise<RunResult> {
  const start = Date.now();
  const log = opts.log ?? (() => {});
  const models = modelsOf(opts.model);
  const trainFraction = opts.trainFraction ?? DEFAULT_TRAIN_EVAL_OPTIONS.trainFraction;
  const minTrainReviews = opts.minTrainReviews ?? DEFAULT_TRAIN_EVAL_OPTIONS.minTrainReviews;
  const needsCompiled = opts.train && (opts.trainer === "wasm" || models.includes("fsrs-7"));
  const compiled = needsCompiled ? await loadCompiledTrainer() : null;

  const tallies = new Map<string, SeriesTally>();
  const timing = new Map<WeightModel, { replayMs: number; reviewsStepped: number; trainMs: number[] }>();
  const foldSkips: Record<string, number> = {};
  let processed = 0;
  let trainedUsers = 0;
  let foldsTrained = 0;
  let reviews = 0;
  const gaps = { total: 0, withSeconds: 0 };

  const absorb = (userId: number, outcome: UserOutcome): void => {
    for (const { spec, predictions } of outcome.series.values()) {
      const id = seriesId(spec);
      let tally = tallies.get(id);
      if (!tally) tallies.set(id, (tally = new SeriesTally(spec)));
      tally.add(userId, predictions);
    }
    for (const [model, t] of outcome.timing) {
      let sum = timing.get(model);
      if (!sum) timing.set(model, (sum = { replayMs: 0, reviewsStepped: 0, trainMs: [] }));
      sum.replayMs += t.replayMs;
      sum.reviewsStepped += t.reviewsStepped;
      if (opts.train && outcome.foldsTrained > 0) sum.trainMs.push(t.trainMs);
    }
    for (const reason of outcome.foldSkips) foldSkips[reason] = (foldSkips[reason] ?? 0) + 1;
    foldsTrained += outcome.foldsTrained;
    if (outcome.foldsTrained > 0) trainedUsers += 1;
  };

  for await (const user of users) {
    try {
      if (user.reviews.length < 6) continue;
      const outcome = opts.train
        ? await trainAndEvaluate(user, {
            models,
            includeSameDay: opts.includeSameDay,
            kfold: opts.kfold,
            trainFraction,
            minTrainReviews,
            trainer: opts.trainer,
            compiled: compiled?.trainer ?? null,
          })
        : evaluateDefaults(user, { models, includeSameDay: opts.includeSameDay });
      absorb(user.userId, outcome);
      reviews += user.reviews.length;
      for (const r of user.reviews) {
        if (!(r.elapsedDays >= 0 || r.elapsedSeconds >= 0)) continue;
        gaps.total += 1;
        if (Number.isFinite(r.elapsedSeconds) && r.elapsedSeconds >= 0) gaps.withSeconds += 1;
      }
      processed += 1;
      if (processed % 25 === 0) {
        const heapMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
        const extra = opts.train ? `, trained: ${trainedUsers}` : "";
        log(`  processed ${processed}/${total} users (heap: ${heapMb} MB${extra})`);
      }
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      log(`  user_id=${user.userId}: skipped (${e.message})`);
    }
  }

  const ordered = [...tallies.values()].sort((a, b) => seriesOrder(a.spec) - seriesOrder(b.spec));
  const byId = (model: WeightModel, weights: WeightSet): SeriesTally | undefined =>
    tallies.get(seriesId({ model, weights, allReviews: false }));
  const weightSets: WeightSet[] = opts.train ? ["default", "trained"] : ["default"];
  const winRates: WinRate[] = [];
  for (const weights of weightSets) {
    const rate = winRate(byId("fsrs-7", weights), byId("fsrs-6", weights));
    if (rate) winRates.push(rate);
  }
  if (opts.train) {
    for (const model of models) {
      const rate = winRate(byId(model, "trained"), byId(model, "default"));
      if (rate) winRates.push(rate);
    }
  }

  const timingReport: Partial<Record<WeightModel, ModelTimingReport>> = {};
  for (const [model, t] of timing) {
    timingReport[model] = {
      replayMs: t.replayMs,
      reviewsStepped: t.reviewsStepped,
      msPer100kReviews: t.reviewsStepped > 0 ? (t.replayMs / t.reviewsStepped) * 100_000 : Number.NaN,
      ...(opts.train ? { trainedUsers: t.trainMs.length, trainMsPerUser: spread(t.trainMs) } : {}),
    };
  }

  const result: RunResult = {
    options: {
      model: opts.model,
      includeSameDay: opts.includeSameDay,
      train: opts.train,
      ...(opts.train ? { trainer: opts.trainer, kfold: opts.kfold, trainFraction, minTrainReviews } : {}),
    },
    ...(compiled ? { compiledTrainer: compiled.build } : {}),
    usersProcessed: processed,
    ...(opts.train ? { usersTrained: trainedUsers, foldsTrained, foldSkips } : {}),
    reviews,
    gaps,
    series: ordered.map((tally) => tally.report()),
    winRates,
    timing: timingReport,
    defaultWeights: { "fsrs-6": "STANDARD (FSRS_WEIGHTS_STANDARD)", "fsrs-7": "FSRS7_DEFAULT_WEIGHTS" },
    durationMs: Date.now() - start,
  };

  if (opts.outPath) {
    mkdirSync(dirname(opts.outPath), { recursive: true });
    writeFileSync(opts.outPath, JSON.stringify(result, null, 2));
  }
  return result;
}

async function* datasetUsers(
  dataPath: string,
  userIds: number[],
  log: (line: string) => void
): AsyncGenerator<UserData> {
  for (const userId of userIds) {
    try {
      yield await loadUser(dataPath, userId);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      const causeMsg = e.cause instanceof Error ? ` <- ${e.cause.message}` : "";
      log(`  user_id=${userId}: skipped (${e.message}${causeMsg})`);
    }
  }
}

export async function runBenchmark(opts: DatasetRunOptions): Promise<RunResult> {
  const allUserIds = discoverUsers(opts.dataPath);
  if (allUserIds.length === 0) {
    throw new Error(`No user_id=* partitions under ${opts.dataPath}. See benchmark/README.md.`);
  }
  const userIds = opts.users === "all" ? allUserIds : allUserIds.slice(0, opts.users);
  const log = opts.log ?? (() => {});
  const result = await runOnUsers(datasetUsers(opts.dataPath, userIds, log), userIds.length, {
    ...opts,
    outPath: undefined,
  });
  result.options = { ...result.options, dataPath: opts.dataPath, users: opts.users };
  if (opts.outPath) {
    mkdirSync(dirname(opts.outPath), { recursive: true });
    writeFileSync(opts.outPath, JSON.stringify(result, null, 2));
  }
  return result;
}

function fixed(value: number | undefined, digits = 4): string {
  return value === undefined || !Number.isFinite(value) ? "n/a" : value.toFixed(digits);
}

function duration(ms: number): string {
  return ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

/** The result as the console summary the CLI and the smoke test print. */
export function formatReport(result: RunResult): string {
  const lines: string[] = [];
  const pad = (s: string, n: number): string => s.padEnd(n);
  const num = (s: string, n: number): string => s.padStart(n);
  lines.push(`users processed:   ${result.usersProcessed}`);
  if (result.usersTrained !== undefined) {
    const skips = Object.entries(result.foldSkips ?? {})
      .map(([reason, n]) => `${reason} x${n}`)
      .join("; ");
    lines.push(`users trained:     ${result.usersTrained} (${result.foldsTrained} folds${skips ? `; skipped: ${skips}` : ""})`);
  }
  const share = result.gaps.total > 0 ? (100 * result.gaps.withSeconds) / result.gaps.total : Number.NaN;
  lines.push(`reviews:           ${result.reviews} (FSRS-7 gaps from elapsed_seconds: ${fixed(share, 1)}%)`);
  lines.push("");
  lines.push(
    `${pad("series", 30)}${num("reviews", 11)}${num("LogLoss", 9)}${num("RMSE(bins)", 12)}${num("AUC", 8)}` +
      `${num("mean p", 8)}${num("mean y", 8)}  |${num("RMSE/user", 11)}${num("AUC/user", 10)}`
  );
  for (const s of result.series) {
    const m = s.metrics;
    lines.push(
      `${pad(s.label, 30)}${num(String(m.count), 11)}${num(fixed(m.logLoss), 9)}${num(fixed(m.rmseBins), 12)}` +
        `${num(fixed(m.auc), 8)}${num(fixed(m.meanPredicted), 8)}${num(fixed(m.meanActual), 8)}  |` +
        `${num(fixed(s.perUser.weightedRmseBins), 11)}${num(fixed(s.perUser.weightedAuc), 10)}`
    );
  }
  const labels = new Map(result.series.map((s) => [s.id, s.label]));
  if (result.winRates.length > 0) lines.push("");
  for (const w of result.winRates) {
    lines.push(
      `${labels.get(w.candidate)} beats ${labels.get(w.baseline)} on log loss for ` +
        `${fixed(100 * w.rate, 1)}% of users (${w.wins}/${w.users}${w.ties ? `, ${w.ties} ties` : ""})`
    );
  }
  lines.push("");
  const timings = Object.entries(result.timing);
  lines.push(
    `replay per 100k reviews: ${timings.map(([model, t]) => `${model.toUpperCase()} ${t.msPer100kReviews.toFixed(0)} ms`).join(", ")}`
  );
  for (const [model, t] of timings) {
    if (!t.trainMsPerUser) continue;
    const s = t.trainMsPerUser;
    lines.push(
      `training per user, ${model.toUpperCase()}: mean ${duration(s.mean)}, median ${duration(s.median)}, max ${duration(s.max)} (${t.trainedUsers} users)`
    );
  }
  if (result.compiledTrainer) lines.push(`compiled trainer:  ${result.compiledTrainer} build`);
  lines.push(`runtime:           ${duration(result.durationMs)}`);
  return lines.join("\n");
}
