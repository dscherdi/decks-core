import { yieldToUI } from "../utils/ui";
import type { GoalTerms } from "./study-goal";
import { simulateStudy, type AnySimulationDeck, type GradeSplit, type SimulatedDay } from "./study-simulation";

/** The furthest date a goal can have, in days from today: three years, a leap day included. */
export const MAX_GOAL_DAYS = 1096;
/** Seconds a review is taken to last before any was timed. */
export const ASSUMED_SECONDS = 6;
/** The longest time a day the planner suggests. */
export const MAX_GOAL_MINUTES = 240;

/** What planning needs about a scope's cards; suspended and archived ones are left out. */
export interface GoalStudy {
  /** Today's study day, as `YYYY-MM-DD`. */
  today: string;
  /** Days from today's start to now. */
  now: number;
  decks: { deck: AnySimulationDeck; unseen: number }[];
  grades: GradeSplit;
  /** Measured seconds per answer; null before any was timed. */
  secondsPerReview: number | null;
  total: number;
  /** Cards reviewed at least once, today's included. */
  seen: number;
  learnedToday: number;
  studiedToday: boolean;
}

export interface GoalWeek {
  newMinutes: number;
  reviewMinutes: number;
}

/** What following a goal at one pace comes to. */
export interface GoalPlan {
  terms: GoalTerms;
  /** Days from today to the date. */
  days: number;
  /** New cards on a study day. */
  newPerDay: number;
  /** Cards the goal is about: every card, or its first few. */
  cards: number;
  /** How many of those are seen by the date. */
  seen: number;
  /** How many of those are expected to be remembered on the date. */
  remembered: number;
  /** Minutes on an average study day, and on the longest one. */
  averageMinutes: number;
  busiestMinutes: number;
  /** The day the last new card comes; null when none is left. */
  lastNewDate: string | null;
  /** By calendar week from Monday, the current one first. */
  weeks: GoalWeek[];
  /** The same by calendar month. */
  months: GoalWeek[];
  /** Seconds a card takes, its returns on the same day included. */
  secondsPerCard: number;
}

/** Midday UTC, so calendar arithmetic on a date never meets a clock change. */
function dateValue(date: string): number {
  return Date.parse(`${date}T12:00:00Z`);
}

/** Calendar days from one `YYYY-MM-DD` date to another. */
export function daysBetween(from: string, to: string): number {
  return Math.round((dateValue(to) - dateValue(from)) / 86400000);
}

export function dateAfter(date: string, days: number): string {
  return new Date(dateValue(date) + days * 86400000).toISOString().slice(0, 10);
}

/** Calendar months from one date's month to another's. */
function monthsBetween(from: string, to: string): number {
  return (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));
}

/** The date's weekday as `Date.getDay()` numbers it. */
export function weekdayOf(date: string): number {
  return new Date(dateValue(date)).getUTCDay();
}

/** Days kept free of new cards before the date, as slack for missed ones. */
export function goalBuffer(days: number): number {
  return Math.min(7, Math.floor(days / 10));
}

/** The days before the date that are studied, and those of them that bring in new cards, counted from today. */
export function goalDays(terms: GoalTerms, today: string): { studied: boolean[]; newDays: number[] } {
  const days = Math.max(0, daysBetween(today, terms.targetDate));
  const first = weekdayOf(today);
  const studied = Array.from({ length: days }, (_, day) => terms.studyDays.includes((first + day) % 7));
  const all = studied.flatMap((on, day) => (on ? [day] : []));
  const early = all.filter((day) => day < days - goalBuffer(days));
  // When the only study days are the last few, they have to bring in the cards.
  return { studied, newDays: early.length > 0 ? early : all };
}

/** Cards the goal is about, and how many of them were unseen when today began. */
export function goalNeed(terms: GoalTerms, study: Pick<GoalStudy, "total" | "seen" | "learnedToday">): { cards: number; need: number } {
  const cards = Math.min(study.total, terms.cards ?? Infinity);
  return { cards, need: Math.max(0, cards - Math.max(0, study.seen - study.learnedToday)) };
}

/** New cards a study day that reach every card of the goal; 0 when all are seen or no day is left. */
export function goalPace(terms: GoalTerms, study: Pick<GoalStudy, "today" | "total" | "seen" | "learnedToday">): number {
  const { need } = goalNeed(terms, study);
  const { newDays } = goalDays(terms, study.today);
  return newDays.length > 0 ? Math.ceil(need / newDays.length) : 0;
}

/** Each deck's share of every day's new cards: the next one always comes from the deck that is furthest behind. */
function sharePerDeck(perDay: readonly number[], unseen: readonly number[]): number[][] {
  const shares = unseen.map(() => new Array<number>(perDay.length).fill(0));
  const given = unseen.map(() => 0);
  perDay.forEach((count, day) => {
    for (let card = 0; card < count; card++) {
      let next = -1;
      let furthest = 1;
      unseen.forEach((n, i) => {
        const progress = (given[i] + 0.5) / n;
        if (given[i] < n && progress < furthest) {
          furthest = progress;
          next = i;
        }
      });
      if (next < 0) return;
      given[next]++;
      shares[next][day]++;
    }
  });
  return shares;
}

/** Simulations to average: a large deck evens itself out. */
function runsFor(study: GoalStudy): number {
  return study.total > 2000 ? 1 : study.total > 800 ? 2 : 4;
}

interface PreparedPlan {
  runs: number;
  run(index: number): SimulatedDay[];
  finish(results: readonly SimulatedDay[][]): GoalPlan;
}

function preparePlan(study: GoalStudy, terms: GoalTerms, pace: number | undefined, runs = runsFor(study)): PreparedPlan {
  const days = Math.max(0, Math.min(MAX_GOAL_DAYS, daysBetween(study.today, terms.targetDate)));
  const { studied, newDays } = goalDays(terms, study.today);
  const { cards, need } = goalNeed(terms, study);
  const newPerDay = Math.max(0, pace ?? goalPace(terms, study));
  const perDay = new Array<number>(days + 1).fill(0);
  let left = Math.max(0, need - study.learnedToday);
  let lastNewDay = -1;
  for (const day of newDays) {
    // Today brings only what today's learning has not taken yet.
    const count = Math.min(left, day === 0 ? Math.max(0, newPerDay - study.learnedToday) : newPerDay);
    if (count <= 0) continue;
    perDay[day] = count;
    left -= count;
    lastNewDay = day;
  }
  const shares = sharePerDeck(
    perDay,
    study.decks.map((deck) => deck.unseen)
  );
  const decks = study.decks.map(({ deck }, i): AnySimulationDeck => ({ ...deck, newPerDay: shares[i], studied: [...studied, false] }));

  const finish = (results: readonly SimulatedDay[][]): GoalPlan => {
    const seconds = study.secondsPerReview ?? ASSUMED_SECONDS;
    const mean = (day: number, of: (result: SimulatedDay) => number) =>
      results.reduce((sum, result) => sum + of(result[day]), 0) / results.length;
    const ahead = Array.from({ length: days }, (_, day) => ({
      fresh: (mean(day, (result) => result.learned) * seconds) / 60,
      review: (mean(day, (result) => result.reviews + result.repeats) * seconds) / 60,
      cards: mean(day, (result) => result.learned + result.reviews),
    }));
    const open = ahead.filter((_, day) => studied[day]);
    // A day already begun holds only its rest, so it would pull the average down.
    const whole = study.studiedToday && studied[0] && open.length > 1 ? open.slice(1) : open;
    const total = open.reduce((sum, day) => sum + day.fresh + day.review, 0);
    const cardsStudied = open.reduce((sum, day) => sum + day.cards, 0);
    const weeks: GoalWeek[] = [];
    const months: GoalWeek[] = [];
    const intoWeek = (weekdayOf(study.today) + 6) % 7;
    ahead.forEach((day, i) => {
      const week = (weeks[Math.floor((i + intoWeek) / 7)] ??= { newMinutes: 0, reviewMinutes: 0 });
      const month = (months[monthsBetween(study.today, dateAfter(study.today, i))] ??= { newMinutes: 0, reviewMinutes: 0 });
      for (const span of [week, month]) {
        span.newMinutes += day.fresh;
        span.reviewMinutes += day.review;
      }
    });
    return {
      terms,
      days,
      newPerDay,
      cards,
      seen: cards - left,
      remembered: Math.min(
        cards,
        mean(days, (result) => result.remembered)
      ),
      averageMinutes: whole.length > 0 ? whole.reduce((sum, day) => sum + day.fresh + day.review, 0) / whole.length : 0,
      busiestMinutes: Math.max(0, ...whole.map((day) => day.fresh + day.review)),
      lastNewDate: lastNewDay >= 0 ? dateAfter(study.today, lastNewDay) : null,
      weeks,
      months,
      secondsPerCard: cardsStudied > 0 ? (total * 60) / cardsStudied : seconds,
    };
  };
  return { runs, run: (index) => simulateStudy(decks, study.grades, days + 1, { seed: index + 1, now: study.now }), finish };
}

/** The goal followed at `pace` new cards a study day, or at the pace that reaches every card. */
export function planGoal(study: GoalStudy, terms: GoalTerms, pace?: number, runs?: number): GoalPlan {
  const plan = preparePlan(study, terms, pace, runs);
  return plan.finish(Array.from({ length: plan.runs }, (_, index) => plan.run(index)));
}

/** Whether a plan's average day is within the time asked for, as the rounded minutes on screen read. */
function withinTime(plan: GoalPlan): boolean {
  return plan.terms.minutes === null || Math.round(plan.averageMinutes) <= plan.terms.minutes;
}

/** The shortest time a day a goal can keep to, in whole minutes, from its plan at one new card a study day. */
function leastMinutes(slowest: GoalPlan, full: GoalPlan): number {
  return Math.max(1, Math.round(Math.min(slowest.averageMinutes, full.averageMinutes)));
}

export interface SolvedGoal {
  /** The goal within its time a day. */
  plan: GoalPlan;
  /** The pace that reaches every card, whatever time it takes. */
  full: GoalPlan;
  /** Every card of the goal is seen by the date. */
  fits: boolean;
  /** The shortest time a day that still brings in one new card a study day, or that the reviews alone take. */
  least: number;
}

/** Changes that would make a goal fit; null where none does. */
export interface GoalWays {
  moreTime: GoalPlan | null;
  laterDate: GoalPlan | null;
  fewerCards: GoalPlan | null;
}

interface SolveOptions {
  runs?: number;
  /** Asked between simulations; a stale search stops and gives null. */
  current?: () => boolean;
}

/** Simulates one plan, giving the screen a turn before each run; null once the search is stale. */
async function planned(study: GoalStudy, terms: GoalTerms, pace: number | undefined, options: SolveOptions): Promise<GoalPlan | null> {
  const plan = preparePlan(study, terms, pace, options.runs);
  const results: SimulatedDay[][] = [];
  for (let index = 0; index < plan.runs; index++) {
    await yieldToUI();
    if (options.current && !options.current()) return null;
    results.push(plan.run(index));
  }
  return plan.finish(results);
}

/** The least time a day for a plan that reaches every card; null once the search is stale. */
export async function leastGoalMinutes(study: GoalStudy, full: GoalPlan, options: SolveOptions = {}): Promise<number | null> {
  const slowest = full.newPerDay > 1 ? await planned(study, full.terms, 1, options) : full;
  return slowest && leastMinutes(slowest, full);
}

/** The plan for a goal: the pace that reaches every card, or the highest one its time a day allows. */
export async function solveGoal(study: GoalStudy, terms: GoalTerms, options: SolveOptions = {}): Promise<SolvedGoal | null> {
  const full = await planned(study, terms, undefined, options);
  if (!full) return null;
  const slowest = full.newPerDay > 1 ? await planned(study, terms, 1, options) : full;
  if (!slowest) return null;
  const least = leastMinutes(slowest, full);
  if (withinTime(full)) return { plan: full, full, fits: full.seen >= full.cards, least };
  if (!withinTime(slowest)) {
    const none = await planned(study, terms, 0, options);
    return none && { plan: none, full, fits: false, least };
  }
  let low = slowest;
  let high = full;
  // The load grows almost straight with the pace, so guessing on the line between both ends takes few tries.
  while (high.newPerDay - low.newPerDay > 1) {
    const limit = (terms.minutes ?? 0) + 0.49;
    const share = (limit - low.averageMinutes) / Math.max(1e-6, high.averageMinutes - low.averageMinutes);
    const guess = Math.round(low.newPerDay + share * (high.newPerDay - low.newPerDay));
    const plan = await planned(study, terms, Math.min(high.newPerDay - 1, Math.max(low.newPerDay + 1, guess)), options);
    if (!plan) return null;
    if (withinTime(plan)) low = plan;
    else high = plan;
  }
  return { plan: low, full, fits: false, least };
}

/** The first date after the goal's whose full plan keeps to the time a day, within 2% of the time until it. */
async function laterDate(study: GoalStudy, solved: SolvedGoal, options: SolveOptions): Promise<GoalPlan | null> {
  const { terms, days, newPerDay } = solved.plan;
  const at = (ahead: number) => planned(study, { ...terms, targetDate: dateAfter(study.today, ahead) }, undefined, options);
  const reach = newPerDay > 0 ? Math.ceil((days * solved.full.newPerDay) / newPerDay) : days * 2;
  let short = days;
  let ahead = Math.min(MAX_GOAL_DAYS, Math.max(days + 1, reach));
  let best: GoalPlan | null = null;
  while (best === null) {
    const plan = await at(ahead);
    if (!plan) return null;
    if (withinTime(plan) && plan.seen >= plan.cards) best = plan;
    else if (ahead >= MAX_GOAL_DAYS) return null;
    else {
      short = ahead;
      ahead = Math.min(MAX_GOAL_DAYS, Math.ceil(ahead * 1.3) + 1);
    }
  }
  while (best.days - short > Math.max(1, Math.floor(best.days / 50))) {
    const plan = await at(Math.floor((short + best.days) / 2));
    if (!plan) return null;
    if (withinTime(plan) && plan.seen >= plan.cards) best = plan;
    else short = plan.days;
  }
  return best;
}

/** More time a day, a later date or fewer cards, each worked out so that the goal then fits. */
export async function goalWays(study: GoalStudy, solved: SolvedGoal, options: SolveOptions = {}): Promise<GoalWays | null> {
  const { plan, full } = solved;
  const minutes = Math.max(5, Math.ceil(full.averageMinutes / 5) * 5);
  const moreTime = minutes <= MAX_GOAL_MINUTES && full.seen >= full.cards ? { ...full, terms: { ...full.terms, minutes } } : null;
  const later = await laterDate(study, solved, options);
  if (options.current && !options.current()) return null;
  // A round number reads as a choice; a small one is kept exact.
  const cards = plan.seen >= 100 ? Math.floor(plan.seen / 10) * 10 : plan.seen;
  const fewer = cards > study.seen ? await planned(study, { ...plan.terms, cards }, undefined, options) : null;
  if (options.current && !options.current()) return null;
  return { moreTime, laterDate: later, fewerCards: fewer && withinTime(fewer) ? fewer : null };
}
