import { type FSRS, intervalStudyDays, type ReviewState } from "../algorithm/fsrs";
import {
  fsrs7Init,
  fsrs7IntervalDays,
  fsrs7Recall,
  fsrs7RecallCurve,
  fsrs7Step,
  type Fsrs7MemoryState,
  type Fsrs7Rating,
} from "../algorithm/fsrs7";

/** How a deck's cards remember and when they come back. */
export interface SimulationModel<S> {
  readonly kind: "fsrs-6" | "fsrs-7";
  /** A new card's state after its first review. */
  first(grade: number): S;
  /** The state after a review `elapsed` (fractional) days after the last; `sameDay` when on the same study day. */
  step(state: S, grade: number, elapsed: number, sameDay: boolean): S;
  /** The chance of recall `elapsed` days after the last review. */
  recall(state: S, elapsed: number): number;
  /** The same, prepared once for a state evaluated on many days. */
  recallCurve(state: S): (elapsed: number) => number;
  /** Minutes until the card is due after a review graded `grade`. */
  intervalMinutes(state: S, grade: number): number;
}

/** A review card when the simulation starts. Times are in days from the first simulated study day's start. */
export interface SimulationCard<S = ReviewState> {
  state: S;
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

export interface SimulationDeck<S = ReviewState> {
  model: SimulationModel<S>;
  cards: readonly SimulationCard<S>[];
  /** New cards learned on each simulated day. */
  newPerDay: readonly number[];
  /** Due cards reviewed a day at most; Infinity for no limit. */
  reviewLimit: number;
  /** The same for the first day, after what was reviewed on it already. */
  firstDayReviewLimit: number;
  /** Per simulated day, false for a day off: its due cards wait for the next day studied. Every day when absent. */
  studied?: readonly boolean[];
}

export interface SimulatedDay {
  /** Due cards reviewed. */
  reviews: number;
  /** Same-day returns of a card that was forgotten or given an interval under a day. */
  repeats: number;
  learned: number;
  /** Due cards still waiting at the day's end. */
  backlog: number;
  /** Cards expected to be remembered as the day starts, before its reviews (the first day at `now`): the summed chance of recall. */
  remembered: number;
}

export type AnySimulationDeck = SimulationDeck<ReviewState> | SimulationDeck<Fsrs7MemoryState>;

function isFsrs7Deck(deck: AnySimulationDeck): deck is SimulationDeck<Fsrs7MemoryState> {
  return deck.model.kind === "fsrs-7";
}

export interface SimulationOptions {
  /** Runs averaged together; more runs give a smoother result. */
  runs?: number;
  seed?: number;
  /** Days from the first day's start to now, when the first day's `remembered` is taken. */
  now?: number;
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

/** FSRS-6 as the scheduler runs it: same-day returns take the short-term formula. */
export function fsrs6SimulationModel(fsrs: FSRS): SimulationModel<ReviewState> {
  const { decay, factor } = fsrs.curveShape();
  return {
    kind: "fsrs-6",
    first: (grade) => fsrs.firstReview(grade),
    step: (state, grade, elapsed, sameDay) => fsrs.reviewStep(state, grade, elapsed, sameDay),
    recall: (state, elapsed) =>
      state.stability > 0 ? Math.pow(1 + (factor * Math.max(0, elapsed)) / state.stability, -decay) : 0,
    recallCurve: (state) => (elapsed) =>
      state.stability > 0 ? Math.pow(1 + (factor * Math.max(0, elapsed)) / state.stability, -decay) : 0,
    intervalMinutes: (state, grade) => fsrs.reviewIntervalMinutes(state.stability, grade),
  };
}

/** FSRS-7 with `weights`, at the deck's desired retention and interval bounds. */
export function fsrs7SimulationModel(
  weights: readonly number[],
  desiredRetention: number,
  minMinutes: number,
  maxIntervalDays: number
): SimulationModel<Fsrs7MemoryState> {
  const grade = (value: number): Fsrs7Rating => (value <= 1 ? 1 : value >= 4 ? 4 : value === 2 ? 2 : 3);
  return {
    kind: "fsrs-7",
    first: (value) => fsrs7Init(grade(value), weights),
    step: (state, value, elapsed) => fsrs7Step(state, Math.max(0, elapsed), grade(value), weights),
    recall: (state, elapsed) => fsrs7Recall(state, Math.max(0, elapsed), weights),
    recallCurve: (state) => fsrs7RecallCurve(state, weights),
    intervalMinutes: (state) => {
      const minutes = fsrs7IntervalDays(state, desiredRetention, weights) * 1440;
      return Number.isFinite(minutes) ? Math.min(Math.max(minutes, minMinutes), maxIntervalDays * 1440) : minMinutes;
    },
  };
}

interface Card<S> {
  state: S;
  lastReview: number;
  dueDay: number;
  /** The first day `remembered` counts the card on its current state. */
  countFrom: number;
}

const byDue = <S>(a: Card<S>, b: Card<S>) => a.dueDay - b.dueDay || a.lastReview - b.lastReview;

function simulateDeck<S>(
  deck: SimulationDeck<S>,
  split: GradeSplit,
  out: SimulatedDay[],
  random: () => number,
  now: number
): void {
  const days = out.length;
  const { model } = deck;
  const arriving: Card<S>[][] = Array.from({ length: days }, () => []);
  let waiting: Card<S>[] = [];

  // The chance of recall on each sampled day from the card's last review up to `until`.
  const step = rememberedStep(days);
  const remember = (card: Card<S>, until: number) => {
    const from = card.countFrom;
    const first = Math.ceil(from / step) * step;
    const last = days - 1;
    const tail = last % step !== 0 && from <= last && last < until;
    if (first >= until && !tail) return;
    const recall = model.recallCurve(card.state);
    for (let day = first; day < until; day += step) {
      out[day].remembered += recall((day === 0 ? now : day) - card.lastReview);
    }
    if (tail) out[last].remembered += recall(last - card.lastReview);
  };

  // Returns within the day are answered "Good", each after the interval before it, until the interval reaches a day.
  const settle = (card: Card<S>, state: S, grade: number, day: number) => {
    let next = state;
    let minutes = model.intervalMinutes(next, grade);
    let studyDays = intervalStudyDays(minutes);
    for (let i = 0; studyDays === null && i < MAX_SAME_DAY_RETURNS; i++) {
      out[day].repeats++;
      next = model.step(next, GOOD, minutes / 1440, true);
      minutes = model.intervalMinutes(next, GOOD);
      studyDays = intervalStudyDays(minutes);
    }
    card.state = next;
    card.lastReview = day;
    card.dueDay = day + (studyDays ?? 1);
    card.countFrom = day + 1;
    if (card.dueDay < days) arriving[card.dueDay].push(card);
    else remember(card, days);
  };

  for (const input of deck.cards) {
    const card: Card<S> = {
      state: input.state,
      lastReview: Number.isFinite(input.lastReview) ? input.lastReview : Math.min(0, Math.floor(input.dueDay)),
      dueDay: Math.floor(input.dueDay),
      countFrom: 0,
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
    const open = day === 0 ? deck.firstDayReviewLimit : deck.reviewLimit;
    const limit = deck.studied?.[day] === false ? 0 : open;
    const reviews = Math.min(waiting.length + today.length, Math.max(0, Math.floor(limit)));
    // Oldest first: the cards already waiting, then today's, whose order only matters when some must wait.
    if (reviews < waiting.length + today.length) today.sort(byDue);
    const queue = waiting.length > 0 ? waiting.concat(today) : today;

    for (let i = 0; i < reviews; i++) {
      const card = queue[i];
      remember(card, day + 1);
      const elapsed = Math.max(0, day - card.lastReview);
      const recalled = random() < model.recall(card.state, elapsed);
      const grade = recalled ? 2 + pick(split.recalled, random()) : 1;
      out[day].reviews++;
      settle(card, model.step(card.state, grade, elapsed, false), grade, day);
    }
    waiting = reviews > 0 ? queue.slice(reviews) : queue;
    out[day].backlog += waiting.length;

    for (let i = 0; i < (deck.newPerDay[day] ?? 0); i++) {
      const grade = 1 + pick(split.first, random());
      out[day].learned++;
      const first = model.first(grade);
      settle({ state: first, lastReview: day, dueDay: day, countFrom: day + 1 }, first, grade, day);
    }
  }
  for (const card of waiting) remember(card, days);
}

/**
 * Simulates `days` study days of the decks, each on its own limits: due cards are reviewed up to the limit and the
 * rest wait, a review is remembered with the card's chance of recall on the day, and grades follow `split`.
 */
export function simulateStudy(
  decks: readonly AnySimulationDeck[],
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
    decks.forEach((deck, i) => {
      const random = mulberry32((options.seed ?? 1) + run * 0x9e3779b1 + i * 0x85ebca6b);
      if (isFsrs7Deck(deck)) simulateDeck(deck, split, total, random, options.now ?? 0);
      else simulateDeck(deck, split, total, random, options.now ?? 0);
    });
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
