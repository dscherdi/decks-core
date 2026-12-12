import {
  FSRS7_DIFFICULTY_MAX,
  FSRS7_DIFFICULTY_MIN,
  FSRS7_STABILITY_MAX,
  FSRS7_STABILITY_MIN,
  fsrs7Init,
  fsrs7IntervalDays,
  fsrs7Recall,
  fsrs7S90,
  fsrs7Step,
  type Fsrs7MemoryState,
  type Fsrs7Rating,
} from "./fsrs7";

const DAY_MS = 86_400_000;
const SEED_ITERATIONS = 60;

/** One review as replay reads it from `review_logs`. */
export interface MemoryReview {
  rating: number;
  /** Epoch ms. */
  reviewedAt: number;
  /** The card's previous review, epoch ms, as the log recorded it. */
  lastReviewedAt: number | null;
  oldState: "new" | "review";
  oldStability: number;
  oldDifficulty: number;
  /** Written by an import to carry a card's state, not a review: replay starts from it. */
  seed?: boolean;
  newStability?: number;
  newDifficulty?: number;
}

/** A card's FSRS-7 memory and when it was last reviewed (epoch ms). */
export interface Fsrs7Memory {
  state: Fsrs7MemoryState;
  lastReviewedAt: number;
}

/** What one FSRS-7 review does to a card. */
export interface Fsrs7Outcome {
  state: Fsrs7MemoryState;
  /** Days until recall falls to 90%; stored as the card's stability. */
  s90: number;
  /** Fractional days until recall falls to the desired retention. */
  intervalDays: number;
  /** Recall chance at the review; 1 for a new card. */
  recall: number;
}

function isRating(value: number): value is Fsrs7Rating {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

/** An FSRS-7 state with the given S90 and difficulty, for a card whose history starts part-way. */
export function fsrs7FromS90(s90: number, difficulty: number, w: readonly number[]): Fsrs7MemoryState {
  const d = Math.min(Math.max(Number.isFinite(difficulty) ? difficulty : 5, FSRS7_DIFFICULTY_MIN), FSRS7_DIFFICULTY_MAX);
  const at = (k: number): Fsrs7MemoryState => ({ stabilitySlow: k, stabilityFast: Math.max(k * 0.8, FSRS7_STABILITY_MIN), difficulty: d });
  let low = Math.log(FSRS7_STABILITY_MIN);
  let high = Math.log(FSRS7_STABILITY_MAX);
  for (let i = 0; i < SEED_ITERATIONS; i++) {
    const mid = (low + high) / 2;
    if (fsrs7S90(at(Math.exp(mid)), w) < s90) low = mid;
    else high = mid;
  }
  return at(Math.exp((low + high) / 2));
}

/** The memory a card's reviews leave, replayed oldest first; null when there is none to replay. */
export function fsrs7MemoryFromHistory(reviews: readonly MemoryReview[], w: readonly number[]): Fsrs7Memory | null {
  let memory: Fsrs7Memory | null = null;
  for (const review of reviews) {
    if (!Number.isFinite(review.reviewedAt)) continue;
    if (review.seed) {
      if ((review.newStability ?? 0) > 0) {
        const state = fsrs7FromS90(review.newStability ?? 0, review.newDifficulty ?? 5, w);
        memory = { state, lastReviewedAt: review.reviewedAt };
      }
      continue;
    }
    if (!isRating(review.rating)) continue;
    if (review.oldState === "new") {
      memory = { state: fsrs7Init(review.rating, w), lastReviewedAt: review.reviewedAt };
      continue;
    }
    if (!memory) {
      // The history begins part-way: start from the state the log recorded before this review.
      const seededAt = review.lastReviewedAt;
      if (!(review.oldStability > 0) || seededAt === null || !(seededAt <= review.reviewedAt)) {
        memory = { state: fsrs7Init(review.rating, w), lastReviewedAt: review.reviewedAt };
        continue;
      }
      memory = { state: fsrs7FromS90(review.oldStability, review.oldDifficulty, w), lastReviewedAt: seededAt };
    }
    const elapsed = Math.max(0, (review.reviewedAt - memory.lastReviewedAt) / DAY_MS);
    memory = { state: fsrs7Step(memory.state, elapsed, review.rating, w), lastReviewedAt: review.reviewedAt };
  }
  return memory;
}

/** A review of a card with `memory` (null for a new card) at `now` (epoch ms). */
export function fsrs7Review(
  memory: Fsrs7Memory | null,
  rating: Fsrs7Rating,
  now: number,
  desiredRetention: number,
  w: readonly number[]
): Fsrs7Outcome {
  let state: Fsrs7MemoryState;
  let recall = 1;
  if (!memory) {
    state = fsrs7Init(rating, w);
  } else {
    const elapsed = Math.max(0, (now - memory.lastReviewedAt) / DAY_MS);
    recall = fsrs7Recall(memory.state, elapsed, w);
    state = fsrs7Step(memory.state, elapsed, rating, w);
  }
  return {
    state,
    s90: fsrs7S90(state, w),
    intervalDays: fsrs7IntervalDays(state, desiredRetention, w),
    recall,
  };
}
