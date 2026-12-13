/** Options for the benchmark's `--train` mode, and the in-house FSRS-6 optimiser behind `--trainer ts`. */
import type { RatingLabel } from "../src/algorithm/fsrs";
import {
  optimizeWeights,
  type OptimizerReviewInput,
  type TrainingResult,
} from "../src/algorithm/fsrs-optimizer";
import type { ReviewRecord } from "./loadDataset";

const RATING_LABELS: readonly RatingLabel[] = [
  "again",
  "hard",
  "good",
  "easy",
] as const;

const EPOCH_MS = Date.UTC(2020, 0, 1, 12, 0, 0);

function recordToOptimizerInput(
  r: ReviewRecord,
  userId: number
): OptimizerReviewInput {
  return {
    flashcardId: `${userId}-${r.cardId}`,
    reviewedAt: new Date(EPOCH_MS + r.dayOffset * 86400000).toISOString(),
    rating: r.rating,
    ratingLabel: RATING_LABELS[r.rating - 1],
    elapsedDays: r.elapsedDays,
  };
}

export interface TrainEvalOptions {
  trainFraction: number; // 0.8 default (single-split mode)
  kfold: number; // 1 = single 80/20 split; >=2 = TimeSeriesSplit (matches srs-benchmark)
  trainBatchCards: number;
  includeSameDay: boolean;
  minTrainReviews: number;
}

export const DEFAULT_TRAIN_EVAL_OPTIONS: TrainEvalOptions = {
  trainFraction: 0.8,
  kfold: 1,
  trainBatchCards: 64,
  includeSameDay: false,
  minTrainReviews: 100,
};

/**
 * Per-user step count matching fsrs-optimizer: `n_epoch * ceil(N / batch_size)`
 * with `n_epoch = 5` and `batch_size = 512`. Floors at 20 steps for tiny
 * users so the optimizer still has room to move from defaults.
 *
 * Reference: open-spaced-repetition/fsrs-optimizer hyperparameters.
 */
function adaptiveSteps(nReviews: number): number {
  const N_EPOCH = 5;
  const BATCH = 512;
  const FLOOR = 20;
  return Math.max(FLOOR, N_EPOCH * Math.ceil(nReviews / BATCH));
}

/** FSRS-6 weights from the in-house optimiser for one training slice; the `--trainer ts` path. */
export async function trainInHouseFsrs6(
  train: readonly ReviewRecord[],
  userId: number,
  options: Pick<TrainEvalOptions, "trainBatchCards" | "minTrainReviews">
): Promise<TrainingResult> {
  const inputs = train.map((r) => recordToOptimizerInput(r, userId));
  return optimizeWeights(inputs, {
    steps: adaptiveSteps(inputs.length),
    batchCards: options.trainBatchCards,
    minReviews: options.minTrainReviews,
    yieldEveryNSteps: 0,
  });
}
