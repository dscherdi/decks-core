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
  /** Days it holds as its last review saved them, which its level goes by until the next one; the model's own without it. */
  stability?: number;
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

export function isFsrs7Deck(deck: AnySimulationDeck): deck is SimulationDeck<Fsrs7MemoryState> {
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
export function fillRemembered(out: SimulatedDay[]): void {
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

/** When a simulated card was last seen and when it comes back, in days. */
export interface CardTimes {
  lastReview: number;
  dueDay: number;
}

/** A card while it is simulated. */
export interface SimulatedCard<S> extends CardTimes {
  state: S;
  /** The first day `remembered` counts the card on its current state. */
  countFrom: number;
  /** Days it holds as saved before the run; null once the run has reviewed it. */
  saved: number | null;
  /** It holds for as long as the run's level asks. */
  held: boolean;
}

/** Longest waiting first. */
export const byDue = (a: CardTimes, b: CardTimes): number => a.dueDay - b.dueDay || a.lastReview - b.lastReview;

/** The recall a card's stability is measured at. */
const LEVEL_RECALL = 0.9;

export interface DeckRunOptions {
  split: GradeSplit;
  /** Study days the run can reach. */
  days: number;
  /** Collects each day's numbers, when they are wanted. */
  out?: SimulatedDay[];
  random: () => number;
  /** Days from the first day's start to now. */
  now?: number;
  /** Days of stability `held` counts cards by; none are counted without it. */
  heldDays?: number;
}

/** One deck's cards on their way through the days; whoever runs it decides what each day takes. */
export class DeckRun<S> {
  readonly cards: SimulatedCard<S>[] = [];
  /** Cards whose stability reaches `heldDays`. */
  held = 0;
  private readonly arriving: (SimulatedCard<S>[] | undefined)[] = [];
  private readonly overdue: SimulatedCard<S>[] = [];
  private readonly days: number;
  private readonly step: number;

  constructor(
    private readonly model: SimulationModel<S>,
    cards: readonly SimulationCard<S>[],
    private readonly options: DeckRunOptions
  ) {
    this.days = options.days;
    // The chance of recall is taken on each sampled day only.
    this.step = rememberedStep(this.days);
    for (const input of cards) {
      const card: SimulatedCard<S> = {
        state: input.state,
        lastReview: Number.isFinite(input.lastReview) ? input.lastReview : Math.min(0, Math.floor(input.dueDay)),
        dueDay: Math.floor(input.dueDay),
        countFrom: 0,
        saved: input.stability ?? null,
        held: false,
      };
      this.cards.push(card);
      this.hold(card);
      // Studied today already and due again today: the review limit counts it once a day, so it waits for tomorrow.
      if (card.lastReview >= 0 && card.dueDay < 1) card.dueDay = 1;
      if (card.dueDay >= this.days) this.remember(card, this.days);
      else if (card.dueDay < 0) this.overdue.push(card);
      else this.wait(card);
    }
    this.overdue.sort(byDue);
  }

  /** The cards already overdue at the start, longest waiting first; handed over once. */
  takeOverdue(): SimulatedCard<S>[] {
    return this.overdue.splice(0);
  }

  /** The cards that come due on `day`; handed over once. */
  arrive(day: number): SimulatedCard<S>[] {
    const cards = this.arriving[day] ?? [];
    this.arriving[day] = undefined;
    return cards;
  }

  private wait(card: SimulatedCard<S>): void {
    (this.arriving[card.dueDay] ??= []).push(card);
  }

  /** Reviews a card and gives the answers it took, its returns on the day included. */
  review(card: SimulatedCard<S>, day: number): number {
    const { split, out, random } = this.options;
    this.remember(card, day + 1);
    const elapsed = Math.max(0, day - card.lastReview);
    const recalled = random() < this.model.recall(card.state, elapsed);
    const grade = recalled ? 2 + pick(split.recalled, random()) : 1;
    if (out) out[day].reviews++;
    return 1 + this.settle(card, this.model.step(card.state, grade, elapsed, false), grade, day);
  }

  /** Learns a new card and gives the answers it took. */
  learn(day: number): number {
    const { split, out, random } = this.options;
    const grade = 1 + pick(split.first, random());
    if (out) out[day].learned++;
    const state = this.model.first(grade);
    const card: SimulatedCard<S> = { state, lastReview: day, dueDay: day, countFrom: day + 1, saved: null, held: false };
    this.cards.push(card);
    return 1 + this.settle(card, state, grade, day);
  }

  /** Counts cards that were never reviewed again up to the last day. */
  finish(waiting: Iterable<SimulatedCard<S>>): void {
    for (const card of waiting) this.remember(card, this.days);
  }

  /** How many cards hold for at least each of `levels` days, by their last review. */
  holding(levels: readonly number[]): number[] {
    return levels.map((days) => this.cards.reduce((n, card) => n + (this.holds(card, days) ? 1 : 0), 0));
  }

  /** Cards expected to be remembered on `day`. */
  remembered(day: number): number {
    return this.cards.reduce((sum, card) => sum + this.model.recall(card.state, Math.max(0, day - card.lastReview)), 0);
  }

  private holds(card: SimulatedCard<S>, days: number): boolean {
    return card.saved !== null ? card.saved >= days : this.model.recall(card.state, days) >= LEVEL_RECALL;
  }

  private hold(card: SimulatedCard<S>): void {
    const { heldDays } = this.options;
    if (heldDays === undefined) return;
    const held = this.holds(card, heldDays);
    if (held !== card.held) this.held += held ? 1 : -1;
    card.held = held;
  }

  // The chance of recall on each sampled day from the card's last review up to `until`.
  private remember(card: SimulatedCard<S>, until: number): void {
    const { step, options } = this;
    const { out, now = 0 } = options;
    if (!out) return;
    const from = card.countFrom;
    const first = Math.ceil(from / step) * step;
    const last = this.days - 1;
    const tail = last % step !== 0 && from <= last && last < until;
    if (first >= until && !tail) return;
    const recall = this.model.recallCurve(card.state);
    for (let day = first; day < until; day += step) {
      out[day].remembered += recall((day === 0 ? now : day) - card.lastReview);
    }
    if (tail) out[last].remembered += recall(last - card.lastReview);
  }

  // Returns within the day are answered "Good", each after the interval before it, until the interval reaches a day.
  private settle(card: SimulatedCard<S>, state: S, grade: number, day: number): number {
    const { model, days } = this;
    let next = state;
    let minutes = model.intervalMinutes(next, grade);
    let studyDays = intervalStudyDays(minutes);
    let returns = 0;
    for (; studyDays === null && returns < MAX_SAME_DAY_RETURNS; returns++) {
      next = model.step(next, GOOD, minutes / 1440, true);
      minutes = model.intervalMinutes(next, GOOD);
      studyDays = intervalStudyDays(minutes);
    }
    const { out } = this.options;
    if (out) out[day].repeats += returns;
    card.state = next;
    card.saved = null;
    card.lastReview = day;
    card.dueDay = day + (studyDays ?? 1);
    card.countFrom = day + 1;
    this.hold(card);
    if (card.dueDay < days) this.wait(card);
    else this.remember(card, days);
    return returns;
  }
}

function simulateDeck<S>(deck: SimulationDeck<S>, options: DeckRunOptions & { out: SimulatedDay[] }): void {
  const { days } = options;
  const run = new DeckRun(deck.model, deck.cards, options);
  let waiting = run.takeOverdue();

  for (let day = 0; day < days; day++) {
    const today = run.arrive(day);
    const open = day === 0 ? deck.firstDayReviewLimit : deck.reviewLimit;
    const reviews = Math.min(waiting.length + today.length, Math.max(0, Math.floor(open)));
    // Oldest first: the cards already waiting, then today's, whose order only matters when some must wait.
    if (reviews < waiting.length + today.length) today.sort(byDue);
    const queue = waiting.length > 0 ? waiting.concat(today) : today;
    for (let i = 0; i < reviews; i++) run.review(queue[i], day);
    waiting = reviews > 0 ? queue.slice(reviews) : queue;
    options.out[day].backlog += waiting.length;
    for (let i = 0; i < (deck.newPerDay[day] ?? 0); i++) run.learn(day);
  }
  run.finish(waiting);
}

export function emptyDays(days: number): SimulatedDay[] {
  return Array.from({ length: Math.max(0, days) }, () => ({ reviews: 0, repeats: 0, learned: 0, backlog: 0, remembered: 0 }));
}

/** Each deck draws from its own sequence, so a longer span leaves the days before it unchanged. */
export function deckRandom(seed: number, run: number, deck: number): () => number {
  return mulberry32(seed + run * 0x9e3779b1 + deck * 0x85ebca6b);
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
  const total = emptyDays(days);
  for (let run = 0; run < runs; run++) {
    decks.forEach((deck, i) => {
      const settings = { split, days: total.length, out: total, random: deckRandom(options.seed ?? 1, run, i), now: options.now ?? 0 };
      if (isFsrs7Deck(deck)) simulateDeck(deck, settings);
      else simulateDeck(deck, settings);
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
