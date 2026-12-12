import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { ILogger } from "../database/DatabaseService.interface";
import { yieldToUI } from "../utils/ui";
import {
  DEFAULT_TRAINING_OPTIONS,
  optimizeWeights,
  weightsLogLoss,
  type TrainingOptions,
  type TrainingProgress,
  type TrainingResult,
} from "../algorithm/fsrs-optimizer";
import { clampWeights } from "../algorithm/fsrs-bounds";
import { FSRS_WEIGHTS_STANDARD } from "../algorithm/fsrs-weights";
import { cardHistories, packHistories, type PackedHistories } from "../algorithm/fsrs-training-data";

export interface TrainedWeights {
  weights: number[];
  /** The trainer's own log loss of the baseline (the defaults unless given) and of the result, when it scores them. */
  beforeLogLoss?: number;
  afterLogLoss?: number;
}

/** Trains FSRS-6 weights from packed card histories, e.g. the reference optimiser compiled for the platform. */
export interface WeightTrainer {
  train(histories: PackedHistories, onProgress?: (fraction: number) => void, baseline?: number[]): Promise<TrainedWeights>;
}

/**
 * Orchestrates a global FSRS weight optimization run:
 * - loads every review_log via the database service (all profiles train)
 * - delegates training to the pure-function optimizer
 * - returns the result for the caller to display + apply
 *
 * This service is read-only with respect to settings — applying trained
 * weights is the caller's responsibility (UI shows before/after, user clicks
 * Apply, caller writes to settings.fsrs.trainedWeights).
 */
export class FsrsOptimizationService {
  constructor(
    private readonly db: IDatabaseService,
    private readonly logger?: ILogger,
    private readonly trainer?: WeightTrainer,
    private readonly nextDayStartsAt = 4
  ) {}

  async run(
    onProgress?: (p: TrainingProgress) => void,
    options?: Partial<TrainingOptions>
  ): Promise<TrainingResult> {
    this.logger?.debug?.("FsrsOptimizationService.run: loading review logs");
    const logs = await this.db.getReviewLogsForTraining();
    this.logger?.debug?.(
      `FsrsOptimizationService.run: ${logs.length} review logs loaded`
    );

    if (this.trainer) return this.runTrainer(this.trainer, logs, onProgress, options);

    // Step count scales with data size (matches fsrs-optimizer's
    // n_epoch=5, batch_size=512), but floored at 100 so lightweight users
    // keep their current behavior. Heavy users get proportionally more
    // gradient updates — measurably better convergence on 5k+ reviews.
    const steps = Math.max(100, 5 * Math.ceil(logs.length / 512));

    return optimizeWeights(logs, {
      yieldFn: yieldToUI,
      steps,
      ...options,
      onProgress,
    });
  }

  /** The injected trainer fits the weights; both sets are scored here the same way as the built-in optimiser. */
  private async runTrainer(
    trainer: WeightTrainer,
    logs: Awaited<ReturnType<IDatabaseService["getReviewLogsForTraining"]>>,
    onProgress?: (p: TrainingProgress) => void,
    options?: Partial<TrainingOptions>
  ): Promise<TrainingResult> {
    const start = Date.now();
    const minReviews = options?.minReviews ?? DEFAULT_TRAINING_OPTIONS.minReviews;
    const histories = cardHistories(logs, { nextDayStartsAt: this.nextDayStartsAt });
    const initial = options?.initial ?? [...FSRS_WEIGHTS_STANDARD];
    const base = {
      reviewsTrained: logs.length,
      cardsTrained: new Set(histories.map((history) => history.cardId)).size,
      steps: 0,
    };
    if (logs.length < minReviews) {
      return {
        ...base,
        ok: false,
        reason: `Need at least ${minReviews} reviews to train, found ${logs.length}`,
        weights: initial.slice(),
        beforeLogLoss: Number.NaN,
        afterLogLoss: Number.NaN,
        durationMs: Date.now() - start,
      };
    }
    const total = 100;
    const trained = await trainer.train(
      packHistories(histories),
      (fraction) => onProgress?.({ step: Math.round(Math.min(Math.max(fraction, 0), 1) * total), totalSteps: total }),
      options?.initial
    );
    const weights = clampWeights(trained.weights.slice());
    return {
      ...base,
      ok: true,
      weights,
      beforeLogLoss: trained.beforeLogLoss ?? weightsLogLoss(logs, initial),
      afterLogLoss: trained.afterLogLoss ?? weightsLogLoss(logs, weights),
      durationMs: Date.now() - start,
    };
  }
}
