import { FSRS, type ReviewState } from "./fsrs";
import { fsrs7Init, fsrs7Recall, fsrs7Step, type Fsrs7MemoryState, type Fsrs7Rating } from "./fsrs7";
import type { MemoryReview } from "./fsrs7-memory";

const DAY_MS = 86_400_000;
const EPSILON = 1e-6;

/** How well each model predicted the same reviews: mean log loss, lower is better. */
export interface ModelComparison {
  /** Reviews scored: those a study day or more after the card's previous review. */
  reviews: number;
  fsrs6LogLoss: number;
  fsrs7LogLoss: number;
}

function studyDay(ms: number, nextDayStartsAt: number): number {
  const local = new Date(ms - nextDayStartsAt * 3_600_000);
  return Math.round(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()) / DAY_MS);
}

function isRating(value: number): value is Fsrs7Rating {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function loss(recall: number, remembered: boolean): number {
  const p = Math.min(Math.max(recall, EPSILON), 1 - EPSILON);
  return -(remembered ? Math.log(p) : Math.log(1 - p));
}

/**
 * Replays every card's history with both models as the scheduler steps them (same-day reviews included) and scores
 * each on the reviews a study day or more after the previous one, the reviews both models are trained to predict.
 */
export function compareModels(
  histories: Iterable<readonly MemoryReview[]>,
  fsrs6Weights: number[] | undefined,
  fsrs7Weights: readonly number[],
  nextDayStartsAt: number
): ModelComparison {
  const fsrs = new FSRS({ profile: fsrs6Weights ? "TRAINED" : "STANDARD", weights: fsrs6Weights, nextDayStartsAt });
  let reviews = 0;
  let sum6 = 0;
  let sum7 = 0;
  for (const history of histories) {
    let state6: ReviewState | null = null;
    let state7: Fsrs7MemoryState | null = null;
    let last = 0;
    for (const review of history) {
      if (!isRating(review.rating) || !Number.isFinite(review.reviewedAt)) continue;
      if (review.oldState === "new" || !state6 || !state7) {
        // Histories that begin part-way are scored from their next first review on.
        if (review.oldState !== "new") continue;
        state6 = fsrs.firstReview(review.rating);
        state7 = fsrs7Init(review.rating, fsrs7Weights);
        last = review.reviewedAt;
        continue;
      }
      const elapsed = Math.max(0, (review.reviewedAt - last) / DAY_MS);
      const sameDay = studyDay(review.reviewedAt, nextDayStartsAt) === studyDay(last, nextDayStartsAt);
      if (!sameDay) {
        const remembered = review.rating > 1;
        sum6 += loss(fsrs.forgettingCurve(elapsed, state6.stability), remembered);
        sum7 += loss(fsrs7Recall(state7, elapsed, fsrs7Weights), remembered);
        reviews++;
      }
      state6 = fsrs.reviewStep(state6, review.rating, elapsed, review.rating !== 1 && sameDay);
      state7 = fsrs7Step(state7, elapsed, review.rating, fsrs7Weights);
      last = review.reviewedAt;
    }
  }
  return {
    reviews,
    fsrs6LogLoss: reviews > 0 ? sum6 / reviews : Number.NaN,
    fsrs7LogLoss: reviews > 0 ? sum7 / reviews : Number.NaN,
  };
}
