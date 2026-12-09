import { type FSRS, intervalStudyDays, type ReviewState } from "../algorithm/fsrs";

/** A review card when the simulation starts. Times are in days from the first simulated study day's start. */
export interface SimulationCard {
  stability: number;
  difficulty: number;
  /** Fractional and negative when in the past; NaN when unknown. */
  lastReview: number;
  /** The study day it is due on: negative when overdue. */
  dueDay: number;
}

/** How often each grade is given, as weights: on a new card's first review, and on a remembered review. */
export interface GradeSplit {
  /** Again, hard, good, easy. */
  first: readonly number[];
  /** Hard, good, easy. */
  recalled: readonly number[];
}

export interface SimulationDeck {
  fsrs: FSRS;
  cards: readonly SimulationCard[];
  /** New cards learned on each simulated day. */
  newPerDay: readonly number[];
  /** Due cards reviewed a day at most; Infinity for no limit. */
  reviewLimit: number;
  /** The same for the first day, after what was reviewed on it already. */
  firstDayReviewLimit: number;
}

export interface SimulatedDay {
  /** Due cards reviewed. */
  reviews: number;
  /** Same-day returns of a card that was forgotten or given an interval under a day. */
  repeats: number;
  learned: number;
  /** Due cards still waiting at the day's end. */
  backlog: number;
  /** Cards expected to be remembered on the day: the sum of every studied card's chance of recall. */
  remembered: number;
}

export interface SimulationOptions {
  /** Runs averaged together; more runs give a smoother result. */
  runs?: number;
  seed?: number;
}

/** Grade weights for a learner without enough history of their own. */
export const DEFAULT_GRADE_SPLIT: GradeSplit = {
  first: [0.24, 0.094, 0.495, 0.171],
  recalled: [0.224, 0.631, 0.145],
};

/** How many logged grades count as much as the defaults when the two are blended. */
const PRIOR_WEIGHT = 50;
const GOOD = 3;
const MAX_SAME_DAY_RETURNS = 5;

/** The learner's grade counts blended with the defaults, so a short history doesn't swing the split. */
export function blendGradeSplit(first: readonly number[], recalled: readonly number[]): GradeSplit {
  const blend = (counts: readonly number[], prior: readonly number[]) => {
    const total = counts.reduce((sum, n) => sum + n, 0);
    return prior.map((p, i) => ((counts[i] ?? 0) + PRIOR_WEIGHT * p) / (total + PRIOR_WEIGHT));
  };
  return { first: blend(first, DEFAULT_GRADE_SPLIT.first), recalled: blend(recalled, DEFAULT_GRADE_SPLIT.recalled) };
}

// A small seeded generator, so the same inputs always simulate the same way.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(weights: readonly number[], roll: number): number {
  const total = weights.reduce((sum, w) => sum + w, 0);
  let left = roll * total;
  for (let i = 0; i < weights.length; i++) {
    left -= weights[i];
    if (left < 0) return i;
  }
  return weights.length - 1;
}

/** Days between the days "remembered" is worked out on: a slow curve, so long runs take it weekly. */
function rememberedStep(days: number): number {
  return days > 120 ? 7 : 1;
}

// Fills the days between sampled ones on a straight line.
function fillRemembered(out: SimulatedDay[]): void {
  const step = rememberedStep(out.length);
  if (step === 1) return;
  const last = out.length - 1;
  for (let day = 0; day < last; day++) {
    if (day % step === 0) continue;
    const before = day - (day % step);
    const after = Math.min(before + step, last);
    const t = (day - before) / (after - before);
    out[day].remembered = out[before].remembered + (out[after].remembered - out[before].remembered) * t;
  }
}

interface Card {
  stability: number;
  difficulty: number;
  lastReview: number;
  dueDay: number;
}

const byDue = (a: Card, b: Card) => a.dueDay - b.dueDay || a.lastReview - b.lastReview;

function simulateDeck(deck: SimulationDeck, split: GradeSplit, out: SimulatedDay[], random: () => number): void {
  const days = out.length;
  const { fsrs } = deck;
  const arriving: Card[][] = Array.from({ length: days }, () => []);
  let waiting: Card[] = [];
  const { decay, factor } = fsrs.curveShape();
  const recall = (elapsed: number, stability: number) =>
    stability > 0 ? Math.pow(1 + (factor * Math.max(0, elapsed)) / stability, -decay) : 0;

  // The chance of recall on each sampled day from the card's last review up to `until`.
  const step = rememberedStep(days);
  const remember = (card: Card, until: number) => {
    const from = Math.max(0, Math.floor(card.lastReview));
    for (let day = Math.ceil(from / step) * step; day < until; day += step) {
      out[day].remembered += recall(day - card.lastReview, card.stability);
    }
    const last = days - 1;
    if (last % step !== 0 && from <= last && last < until) out[last].remembered += recall(last - card.lastReview, card.stability);
  };

  // Returns within the day are answered "Good" until the interval reaches a day.
  const settle = (card: Card, state: ReviewState, grade: number, day: number) => {
    let next = state;
    let studyDays = intervalStudyDays(fsrs.reviewIntervalMinutes(next.stability, grade));
    for (let i = 0; studyDays === null && i < MAX_SAME_DAY_RETURNS; i++) {
      out[day].repeats++;
      next = fsrs.reviewStep(next, GOOD, 0, true);
      studyDays = intervalStudyDays(fsrs.reviewIntervalMinutes(next.stability, GOOD));
    }
    card.stability = next.stability;
    card.difficulty = next.difficulty;
    card.lastReview = day;
    card.dueDay = day + (studyDays ?? 1);
    if (card.dueDay < days) arriving[card.dueDay].push(card);
    else remember(card, days);
  };

  for (const input of deck.cards) {
    if (!(input.stability > 0)) continue;
    const card: Card = {
      stability: input.stability,
      difficulty: input.difficulty,
      lastReview: Number.isFinite(input.lastReview) ? input.lastReview : Math.min(0, Math.floor(input.dueDay)),
      dueDay: Math.floor(input.dueDay),
    };
    // Studied today already and due again today: the review limit counts it once a day, so it waits for tomorrow.
    if (card.lastReview >= 0 && card.dueDay < 1) card.dueDay = 1;
    if (card.dueDay >= days) remember(card, days);
    else if (card.dueDay < 0) waiting.push(card);
    else arriving[card.dueDay].push(card);
  }
  waiting.sort(byDue);

  for (let day = 0; day < days; day++) {
    const today = arriving[day];
    arriving[day] = [];
    const limit = day === 0 ? deck.firstDayReviewLimit : deck.reviewLimit;
    const reviews = Math.min(waiting.length + today.length, Math.max(0, Math.floor(limit)));
    // Oldest first: the cards already waiting, then today's, whose order only matters when some must wait.
    if (reviews < waiting.length + today.length) today.sort(byDue);
    const queue = waiting.length > 0 ? waiting.concat(today) : today;

    for (let i = 0; i < reviews; i++) {
      const card = queue[i];
      remember(card, day);
      const elapsed = Math.max(0, day - card.lastReview);
      const recalled = random() < recall(elapsed, card.stability);
      const grade = recalled ? 2 + pick(split.recalled, random()) : 1;
      out[day].reviews++;
      settle(card, fsrs.reviewStep(card, grade, elapsed, false), grade, day);
    }
    waiting = reviews > 0 ? queue.slice(reviews) : queue;
    out[day].backlog += waiting.length;

    for (let i = 0; i < (deck.newPerDay[day] ?? 0); i++) {
      const grade = 1 + pick(split.first, random());
      out[day].learned++;
      settle({ stability: 0, difficulty: 0, lastReview: day, dueDay: day }, fsrs.firstReview(grade), grade, day);
    }
  }
  for (const card of waiting) remember(card, days);
}

/**
 * Simulates `days` study days of the decks, each on its own limits: due cards are reviewed up to the limit and the
 * rest wait, a review is remembered with the card's chance of recall on the day, and grades follow `split`.
 */
export function simulateStudy(
  decks: readonly SimulationDeck[],
  split: GradeSplit,
  days: number,
  options: SimulationOptions = {}
): SimulatedDay[] {
  const runs = Math.max(1, Math.floor(options.runs ?? 1));
  const total: SimulatedDay[] = Array.from({ length: Math.max(0, days) }, () => ({
    reviews: 0,
    repeats: 0,
    learned: 0,
    backlog: 0,
    remembered: 0,
  }));
  // Each deck draws from its own sequence, so a longer span leaves the days before it unchanged.
  for (let run = 0; run < runs; run++) {
    decks.forEach((deck, i) =>
      simulateDeck(deck, split, total, mulberry32((options.seed ?? 1) + run * 0x9e3779b1 + i * 0x85ebca6b))
    );
  }
  fillRemembered(total);
  if (runs > 1) {
    for (const day of total) {
      day.reviews /= runs;
      day.repeats /= runs;
      day.learned /= runs;
      day.backlog /= runs;
      day.remembered /= runs;
    }
  }
  return total;
}
