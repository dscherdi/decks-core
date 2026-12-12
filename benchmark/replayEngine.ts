import { FSRS, type RatingLabel } from "../src/algorithm/fsrs";
import { fsrs7Init, fsrs7Recall, fsrs7Step, type Fsrs7MemoryState } from "../src/algorithm/fsrs7";
import type { Flashcard } from "../src/database/types";
import type { ReviewRecord, UserData } from "./loadDataset";

const RATING_LABELS: readonly RatingLabel[] = [
  "again",
  "hard",
  "good",
  "easy",
] as const;

const SECONDS_PER_DAY = 86400;

export interface PredictionRecord {
  p: number;
  y: 0 | 1;
  /** Bin key: whole study days, or the exact fractional gap for a same-day review. */
  elapsedDays: number;
  reviewCount: number;
  lapses: number;
  /** On the same study day as the card's previous review. */
  sameDay: boolean;
}

export interface ReplayOptions {
  includeSameDay: boolean;
}

/** Scores only reviews whose position in the user's chronological order is in [from, to). */
export interface ReplayWindow extends ReplayOptions {
  from: number;
  to: number;
}

export interface IndexedReview {
  review: ReviewRecord;
  /** Position in the user's chronological order. */
  index: number;
}

const EPOCH_MS = Date.UTC(2020, 0, 1, 12, 0, 0);

function dayOffsetToDate(dayOffset: number): Date {
  return new Date(EPOCH_MS + dayOffset * 86400000);
}

export function makeNewFlashcard(): Flashcard {
  return {
    id: "",
    deckId: "",
    front: "",
    back: "",
    hint: "",
    type: "header-paragraph",
    sourceFile: "",
    contentHash: "",
    breadcrumb: "",
    notes: "",
    tags: [],
    clozeText: null,
    clozeOrder: null,
    state: "new",
    dueDate: "",
    interval: 0,
    repetitions: 0,
    difficulty: 0,
    stability: 0,
    lapses: 0,
    lastReviewed: null,
    created: "",
    modified: "",
    suspendedAt: null,
    buriedUntil: null,
  };
}

/** A user's reviews oldest first; the sort is stable, so same-day reviews keep the log's order. */
export function chronological(reviews: readonly ReviewRecord[]): ReviewRecord[] {
  return reviews.slice().sort((a, b) => a.dayOffset - b.dayOffset);
}

/** Each card's reviews among the first `end` of `sorted`, oldest first. */
export function cardsOf(sorted: readonly ReviewRecord[], end = sorted.length): IndexedReview[][] {
  const byCard = new Map<string, IndexedReview[]>();
  for (let index = 0; index < end; index++) {
    const review = sorted[index];
    let list = byCard.get(review.cardId);
    if (!list) byCard.set(review.cardId, (list = []));
    list.push({ review, index });
  }
  return [...byCard.values()];
}

/** Fractional days since the card's previous review: from seconds when logged, else whole study days. */
export function exactGapDays(r: ReviewRecord): number {
  if (Number.isFinite(r.elapsedSeconds) && r.elapsedSeconds >= 0) return r.elapsedSeconds / SECONDS_PER_DAY;
  return Number.isFinite(r.elapsedDays) ? Math.max(0, r.elapsedDays) : 0;
}

function inWindow(index: number, window: ReplayWindow): boolean {
  return index >= window.from && index < window.to;
}

/** FSRS-6 through the scheduler's `updateCard`, whole-day gaps; same-day reviews take the short-term step. */
export function replayFsrs6Cards(
  cards: readonly IndexedReview[][],
  fsrs: FSRS,
  window: ReplayWindow
): PredictionRecord[] {
  const predictions: PredictionRecord[] = [];
  for (const reviews of cards) {
    let card = makeNewFlashcard();
    for (let i = 0; i < reviews.length; i++) {
      const { review: r, index } = reviews[i];
      if (i > 0 && inWindow(index, window)) {
        const elapsed = Math.max(0, r.elapsedDays);
        const sameDay = elapsed === 0;
        if (!sameDay || window.includeSameDay) {
          predictions.push({
            p: fsrs.forgettingCurve(elapsed, card.stability),
            y: r.rating === 1 ? 0 : 1,
            elapsedDays: elapsed,
            reviewCount: i + 1,
            lapses: card.lapses,
            sameDay,
          });
        }
      }
      card = fsrs.updateCard(card, RATING_LABELS[r.rating - 1], dayOffsetToDate(r.dayOffset));
    }
  }
  return predictions;
}

/** FSRS-7 with exact fractional gaps, stepping every review including same-day ones. */
export function replayFsrs7Cards(
  cards: readonly IndexedReview[][],
  w: readonly number[],
  window: ReplayWindow
): PredictionRecord[] {
  const predictions: PredictionRecord[] = [];
  for (const reviews of cards) {
    let state: Fsrs7MemoryState = fsrs7Init(reviews[0].review.rating, w);
    let lapses = reviews[0].review.rating === 1 ? 1 : 0;
    for (let i = 1; i < reviews.length; i++) {
      const { review: r, index } = reviews[i];
      const gap = exactGapDays(r);
      if (inWindow(index, window)) {
        const elapsed = Math.max(0, r.elapsedDays);
        const sameDay = elapsed === 0;
        if (!sameDay || window.includeSameDay) {
          predictions.push({
            p: fsrs7Recall(state, gap, w),
            y: r.rating === 1 ? 0 : 1,
            elapsedDays: sameDay ? gap : elapsed,
            reviewCount: i + 1,
            lapses,
            sameDay,
          });
        }
      }
      state = fsrs7Step(state, gap, r.rating, w);
      if (r.rating === 1) lapses++;
    }
  }
  return predictions;
}

export function replayUser(
  user: UserData,
  fsrs: FSRS,
  options: ReplayOptions
): PredictionRecord[] {
  const window = { ...options, from: 0, to: Number.POSITIVE_INFINITY };
  return replayFsrs6Cards(cardsOf(chronological(user.reviews)), fsrs, window);
}

export function replayUserFsrs7(
  user: UserData,
  w: readonly number[],
  options: ReplayOptions
): PredictionRecord[] {
  const window = { ...options, from: 0, to: Number.POSITIVE_INFINITY };
  return replayFsrs7Cards(cardsOf(chronological(user.reviews)), w, window);
}
