import { FSRS, type ReviewState } from "./fsrs";
import { FSRS_WEIGHTS_STANDARD } from "./fsrs-weights";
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

/** A model with the weights to score it with. */
export interface ScoredModel {
  model: "fsrs-6" | "fsrs-7";
  weights: readonly number[];
}

/** Mean log loss of each candidate on the same reviews, in the candidates' order. */
export interface ModelScores {
  /** Reviews scored: those a study day or more after the card's previous review. */
  reviews: number;
  logLosses: number[];
}

interface Replay {
  /** Recall predicted for a review `elapsed` days after the last. */
  predict(elapsed: number): number;
  first(rating: Fsrs7Rating): void;
  step(elapsed: number, rating: Fsrs7Rating, sameDay: boolean): void;
}

function replayOf(candidate: ScoredModel, nextDayStartsAt: number): Replay {
  if (candidate.model === "fsrs-7") {
    const w = candidate.weights;
    let state: Fsrs7MemoryState = fsrs7Init(3, w);
    return {
      predict: (elapsed) => fsrs7Recall(state, elapsed, w),
      first: (rating) => (state = fsrs7Init(rating, w)),
      step: (elapsed, rating) => (state = fsrs7Step(state, elapsed, rating, w)),
    };
  }
  const fsrs = new FSRS({ profile: "TRAINED", weights: [...candidate.weights], nextDayStartsAt });
  let state: ReviewState = fsrs.firstReview(3);
  return {
    predict: (elapsed) => fsrs.forgettingCurve(elapsed, state.stability),
    first: (rating) => (state = fsrs.firstReview(rating)),
    step: (elapsed, rating, sameDay) => (state = fsrs.reviewStep(state, rating, elapsed, rating !== 1 && sameDay)),
  };
}

/**
 * Replays every card's history with each candidate as the scheduler steps it (same-day reviews included) and scores
 * each on the reviews a study day or more after the previous one, the reviews every model is trained to predict.
 */
export function scoreModels(
  histories: Iterable<readonly MemoryReview[]>,
  candidates: readonly ScoredModel[],
  nextDayStartsAt: number
): ModelScores {
  const replays = candidates.map((candidate) => replayOf(candidate, nextDayStartsAt));
  const sums = candidates.map(() => 0);
  let reviews = 0;
  for (const history of histories) {
    let started = false;
    let last = 0;
    for (const review of history) {
      if (review.seed) {
        // An imported state is no review to score from: wait for the card's next first review.
        started = false;
        continue;
      }
      if (!isRating(review.rating) || !Number.isFinite(review.reviewedAt)) continue;
      if (review.oldState === "new" || !started) {
        // Histories that begin part-way are scored from their next first review on.
        if (review.oldState !== "new") continue;
        for (const replay of replays) replay.first(review.rating);
        started = true;
        last = review.reviewedAt;
        continue;
      }
      const elapsed = Math.max(0, (review.reviewedAt - last) / DAY_MS);
      const sameDay = studyDay(review.reviewedAt, nextDayStartsAt) === studyDay(last, nextDayStartsAt);
      if (!sameDay) {
        replays.forEach((replay, i) => (sums[i] += loss(replay.predict(elapsed), review.rating > 1)));
        reviews++;
      }
      for (const replay of replays) replay.step(elapsed, review.rating, sameDay);
      last = review.reviewedAt;
    }
  }
  return { reviews, logLosses: sums.map((sum) => (reviews > 0 ? sum / reviews : Number.NaN)) };
}

/** FSRS-6 (trained, else standard weights) against FSRS-7 on the same reviews. */
export function compareModels(
  histories: Iterable<readonly MemoryReview[]>,
  fsrs6Weights: number[] | undefined,
  fsrs7Weights: readonly number[],
  nextDayStartsAt: number
): ModelComparison {
  const scores = scoreModels(
    histories,
    [
      { model: "fsrs-6", weights: fsrs6Weights ?? FSRS_WEIGHTS_STANDARD },
      { model: "fsrs-7", weights: fsrs7Weights },
    ],
    nextDayStartsAt
  );
  return { reviews: scores.reviews, fsrs6LogLoss: scores.logLosses[0], fsrs7LogLoss: scores.logLosses[1] };
}
