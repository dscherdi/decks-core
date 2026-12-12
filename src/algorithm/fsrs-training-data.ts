// Review history shaped for weight training: one chronological history per card, gaps in days.

const MS_PER_DAY = 86_400_000;

export type TrainingRating = 1 | 2 | 3 | 4;

/** What training needs of a review log; the database's ReviewLog satisfies it. */
export interface TrainingLog {
  /** `log_migrate_*`: a state an import wrote, not a review. */
  id?: string;
  flashcardId: string;
  reviewedAt: string;
  rating: number;
  oldState?: string;
}

export interface TrainingReview {
  rating: TrainingRating;
  /** Days since the card's previous review, fractional; 0 for its first. */
  deltaDays: number;
}

export interface CardHistory {
  cardId: string;
  /** When the history's first review was, in days since 1970 (UTC). */
  startDay: number;
  reviews: TrainingReview[];
}

export interface HistoryOptions {
  /** Counts gaps in whole study days with this rollover hour (local time), as FSRS-6 training does. */
  nextDayStartsAt?: number;
  /** Fractional days between the reviews' own times, as FSRS-7 training takes them; overrides `nextDayStartsAt`. */
  exact?: boolean;
}

/** The local study day a moment falls on, counted from 1970. */
function studyDay(time: number, nextDayStartsAt: number): number {
  const local = time - new Date(time).getTimezoneOffset() * 60_000;
  return Math.floor((local - nextDayStartsAt * 3_600_000) / MS_PER_DAY);
}

function isRating(value: number): value is TrainingRating {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

/** Each card's reviews in order; a review of a card that was new again (reset) starts a fresh history. */
export function cardHistories(logs: readonly TrainingLog[], options: HistoryOptions = {}): CardHistory[] {
  const byCard = new Map<string, { time: number; rating: TrainingRating; oldState?: string; seed: boolean }[]>();
  for (const log of logs) {
    const time = Date.parse(log.reviewedAt);
    if (!Number.isFinite(time) || !isRating(log.rating)) continue;
    let list = byCard.get(log.flashcardId);
    if (!list) byCard.set(log.flashcardId, (list = []));
    list.push({ time, rating: log.rating, oldState: log.oldState, seed: log.id?.startsWith("log_migrate_") ?? false });
  }
  const out: CardHistory[] = [];
  for (const [cardId, list] of byCard) {
    list.sort((a, b) => a.time - b.time);
    const rollover = options.exact ? undefined : options.nextDayStartsAt;
    const gap = (from: number, to: number): number =>
      rollover === undefined ? Math.max(0, (to - from) / MS_PER_DAY) : Math.max(0, studyDay(to, rollover) - studyDay(from, rollover));
    let reviews: TrainingReview[] = [];
    let first = 0;
    let last = 0;
    const flush = () => {
      if (reviews.length > 0) out.push({ cardId, startDay: first / MS_PER_DAY, reviews });
      reviews = [];
    };
    for (const entry of list) {
      // An imported state ends the history; what follows it begins part-way and is left out until the card starts over.
      if (entry.seed) {
        flush();
        continue;
      }
      if (entry.oldState === "new" && reviews.length > 0) flush();
      if (reviews.length === 0 && entry.oldState === "review") continue;
      if (reviews.length === 0) first = entry.time;
      reviews.push({ rating: entry.rating, deltaDays: reviews.length === 0 ? 0 : gap(last, entry.time) });
      last = entry.time;
    }
    flush();
  }
  return out;
}

/** Histories as flat arrays a worker takes in one transfer: per history its length and start, then each review's rating and gap. */
export interface PackedHistories {
  lengths: Uint32Array;
  startDays: Float64Array;
  ratings: Uint8Array;
  deltas: Float32Array;
}

export function packHistories(histories: readonly CardHistory[]): PackedHistories {
  const total = histories.reduce((sum, history) => sum + history.reviews.length, 0);
  const lengths = new Uint32Array(histories.length);
  const startDays = new Float64Array(histories.length);
  const ratings = new Uint8Array(total);
  const deltas = new Float32Array(total);
  let at = 0;
  histories.forEach((history, index) => {
    lengths[index] = history.reviews.length;
    startDays[index] = history.startDay;
    for (const review of history.reviews) {
      ratings[at] = review.rating;
      deltas[at] = review.deltaDays;
      at++;
    }
  });
  return { lengths, startDays, ratings, deltas };
}
