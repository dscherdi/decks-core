import { yieldToUI } from "../utils/ui";
import type { NewCardOrder } from "../database/types";
import { DEFAULT_FSRS_PARAMETERS, validateRequestRetention } from "../algorithm/fsrs-weights";
import { GoalRun, NO_CARDS, wantedToday, withinSeconds, type DayCards, type GoalRunDay, type GoalRunSetup } from "./goal-days";
import { LONGEST_LATE_DAYS, type GoalLevel, type GoalTerms } from "./study-goal";
import type { AnySimulationDeck, GradeSplit } from "./study-simulation";

/** The furthest date a goal can have, in days from today: three years, a leap day included. */
export const MAX_GOAL_DAYS = 1096;
/** Seconds a review is taken to last before any was timed. */
export const ASSUMED_SECONDS = 6;
/** The longest time a day the planner suggests. */
export const MAX_GOAL_MINUTES = 240;
/**
 * The share of a goal's cards its level is meant for, in whole percent: as many as the decks' own retention expects to
 * be remembered. Forgotten cards keep the rest below it.
 */
export function levelShareOf(decks: readonly { cards: number; retention: number }[]): number {
  const usual = DEFAULT_FSRS_PARAMETERS.requestRetention;
  const cards = decks.reduce((sum, deck) => sum + deck.cards, 0);
  const kept = decks.reduce((sum, deck) => sum + deck.cards * (validateRequestRetention(deck.retention) ? deck.retention : usual), 0);
  return cards > 0 ? Math.floor((kept / cards) * 100 + 1e-6) / 100 : usual;
}

/** How many of a goal's cards have to be on its level. */
export function cardsForLevel(cards: number, share: number): number {
  return Math.ceil(cards * share - 1e-9);
}

/** What planning needs about a scope's cards; suspended and archived ones are left out. */
export interface GoalStudy {
  /** Today's study day, as `YYYY-MM-DD`. */
  today: string;
  /** The study day the goal was set on: the late cards' time starts there. */
  setOn: string;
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
  /** The cards reviewed today, new ones apart, by the day they had been due: 0 is today, earlier ones are negative. */
  reviewedToday: readonly number[];
  /** Minutes of a usual study day in the last four weeks, and of the longest, over all decks; null without any. */
  usualMinutes: number | null;
  longestMinutes: number | null;
  /** The order the decks' own profiles take new cards in. */
  newOrder: NewCardOrder;
  /** The share of the cards a level is meant for. */
  levelShare: number;
}

/** Minutes of one day by kind; late are only the cards that were late when the goal began. */
export interface GoalDayLoad {
  studied: boolean;
  due: number;
  late: number;
  fresh: number;
}

/** What following a goal at one pace comes to. */
export interface GoalPlan {
  /** The goal's terms; for a level, the date is the one worked out here. */
  terms: GoalTerms;
  /** Days from today to the date. */
  days: number;
  /** New cards on a study day. */
  newPerDay: number;
  /** The same on average before the last day with new cards, which a limit can make fewer. */
  newOnAverage: number;
  /** Cards the goal is about: every card, or its first few. */
  cards: number;
  /** How many of those are seen by the date. */
  seen: number;
  /** How many of those are expected to be remembered on the date. */
  remembered: number;
  /** The share of them a level is meant for. */
  levelShare: number;
  /** Cards seen by the date, by the level they are on then; learning ones count as young. */
  levels: Record<GoalLevel, number>;
  /** Minutes on an average study day, and on the longest one. */
  averageMinutes: number;
  busiestMinutes: number;
  /** The day the last new card comes; null when none is left. */
  lastNewDate: string | null;
  /** The day the last of the cards late now is caught up; null without any. */
  caughtUpDate: string | null;
  /** Every day before the date, from today. */
  load: GoalDayLoad[];
  /** Some of today is done already, so its load is only the rest. */
  begun: boolean;
  /** What is left to do today; null when today is no study day. */
  today: (DayCards & { minutes: number }) | null;
  /** Seconds one answer takes. */
  secondsPerAnswer: number;
  /** Seconds a reviewed card and a new one take, their returns on the same day included. */
  secondsPerReviewCard: number;
  secondsPerNewCard: number;
  /** Whether the goal's level is reached in the time a goal can take; true for a goal by a date. */
  reached: boolean;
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

/** The date's weekday as `Date.getDay()` numbers it. */
export function weekdayOf(date: string): number {
  return new Date(dateValue(date)).getUTCDay();
}

/** Days kept free of new cards before the date, as slack for missed ones. */
export function goalBuffer(days: number): number {
  return Math.min(7, Math.floor(days / 10));
}

/** The days before the date that are studied, and those of them that bring in new cards, counted from today. */
export function goalDays(terms: Pick<GoalTerms, "targetDate" | "studyDays">, today: string): { studied: boolean[]; newDays: number[] } {
  const days = Math.max(0, daysBetween(today, terms.targetDate));
  const first = weekdayOf(today);
  const studied = Array.from({ length: days }, (_, day) => terms.studyDays.includes((first + day) % 7));
  const all = studied.flatMap((on, day) => (on ? [day] : []));
  const early = all.filter((day) => day < days - goalBuffer(days));
  // When the only study days are the last few, they have to bring in the cards.
  return { studied, newDays: early.length > 0 ? early : all };
}

/** Cards the goal is about, and how many of them were unseen when today began. */
export function goalNeed(terms: Pick<GoalTerms, "cards">, study: Pick<GoalStudy, "total" | "seen" | "learnedToday">): { cards: number; need: number } {
  const cards = Math.min(study.total, terms.cards ?? Infinity);
  return { cards, need: Math.max(0, cards - Math.max(0, study.seen - study.learnedToday)) };
}

/** New cards a study day that reach every card of the goal; 0 when all are seen or no day is left. */
export function goalPace(terms: GoalTerms, study: Pick<GoalStudy, "today" | "total" | "seen" | "learnedToday">): number {
  const { need } = goalNeed(terms, study);
  const { newDays } = goalDays(terms, study.today);
  return newDays.length > 0 ? Math.ceil(need / newDays.length) : 0;
}

/** Days before today that count as due rather than late: cards wait for the next study day, not for a missed one. */
export function lateBefore(studyDays: readonly number[], today: string): number {
  const weekday = weekdayOf(today);
  for (let back = 1; back < 7; back++) {
    if (studyDays.includes((weekday - back + 7) % 7)) return 1 - back;
  }
  return -6;
}

/** Study days left to spread the late cards over, `day` days after `today`; 0 once their time is over. */
export function lateDaysLeft(
  terms: Pick<GoalTerms, "targetDate" | "studyDays" | "level" | "fill">,
  setOn: string,
  today: string,
  day = 0
): number {
  const lateDays = terms.fill.lateDays ?? (terms.level === null ? null : LONGEST_LATE_DAYS);
  const end = lateDays === null ? daysBetween(today, terms.targetDate) : daysBetween(today, dateAfter(setOn, lateDays));
  const first = weekdayOf(today);
  let left = 0;
  for (let at = day; at < end; at++) {
    if (terms.studyDays.includes((first + at) % 7)) left++;
  }
  return left;
}

/** Simulations to average: a large deck evens itself out. */
function runsFor(study: GoalStudy): number {
  return study.total > 2000 ? 1 : study.total > 800 ? 2 : 4;
}

/** Longest stretch of simulating before the screen gets a turn. */
const SLICE_MS = 24;

/** Simulates a goal at `pace` new cards a study day; stops now and then so the screen gets its turn. */
function* followed(study: GoalStudy, terms: GoalTerms, pace?: number, runs = runsFor(study)): Generator<void, GoalPlan> {
  const { today } = study;
  const byLevel = terms.level !== null;
  const horizon = byLevel ? MAX_GOAL_DAYS : Math.max(0, Math.min(MAX_GOAL_DAYS, daysBetween(today, terms.targetDate)));
  const { fill } = terms;
  const { cards, need } = goalNeed(terms, study);
  const newPerDay = fill.newCards ?? Math.max(0, pace ?? goalPace(terms, study));
  const newDays = byLevel ? [] : goalDays(terms, today).newDays;
  const first = weekdayOf(today);
  const studied = (day: number): boolean => day < horizon && terms.studyDays.includes((first + day) % 7);
  const studyDaysFrom = (day: number): number => {
    let left = 0;
    for (let at = day; at < horizon; at++) if (studied(at)) left++;
    return left;
  };
  // With a limit, a day short of time leaves new cards to the days after it.
  const paceOn = (day: number, left: number): number => {
    if (byLevel || fill.newCards !== null) return newPerDay;
    const ahead = newDays.length - lowerBound(newDays, day);
    return Math.max(newPerDay, Math.ceil(left / Math.max(1, ahead > 0 ? ahead : studyDaysFrom(day))));
  };
  const seconds = study.secondsPerReview ?? ASSUMED_SECONDS;
  const early = lateBefore(terms.studyDays, today);
  const lateDays: number[] = [];
  const setup: GoalRunSetup = {
    decks: study.decks,
    grades: study.grades,
    terms,
    horizon: horizon + 1,
    left: Math.max(0, need - study.learnedToday),
    lateBefore: early,
    done: doneToday(study, early),
    answers: terms.minutes === null ? Infinity : (terms.minutes * 60) / seconds,
    studied,
    lateDays: (day) => (lateDays[day] ??= day > 0 && lateDays[day - 1] === 0 ? 0 : lateDaysLeft(terms, study.setOn, today, day)),
    pace: paceOn,
  };
  const following = Array.from({ length: runs }, (_, index) => new GoalRun(setup, index + 1));
  const mean = (of: (index: number) => number): number => following.reduce((sum, _, index) => sum + of(index), 0) / runs;

  const wanted = cardsForLevel(cards, study.levelShare);
  const ahead: { cards: DayCards; answers: DayCards }[] = [];
  let lateLeft = Infinity;
  let caughtUp = -1;
  let lastNew = -1;
  let unseen = setup.left;
  let slice = Date.now();
  let days = 0;
  for (; days < horizon && !(byLevel && mean((index) => following[index].held) >= wanted); days++) {
    if (Date.now() - slice > SLICE_MS) {
      yield;
      slice = Date.now();
    }
    const results: GoalRunDay[] = following.map((run) => run.day(days));
    const kinds = (of: (result: GoalRunDay) => DayCards): DayCards => ({
      due: mean((index) => of(results[index]).due),
      late: mean((index) => of(results[index]).late),
      fresh: mean((index) => of(results[index]).fresh),
    });
    ahead.push({ cards: kinds((result) => result.cards), answers: kinds((result) => result.answers) });
    const late = mean((index) => results[index].lateLeft);
    if (late < 0.5 && lateLeft >= 0.5 && (lateLeft < Infinity || ahead[days].cards.late > 0)) caughtUp = days;
    lateLeft = late;
    const left = mean((index) => results[index].unseen);
    if (left < unseen) lastNew = days;
    unseen = left;
  }

  const sum = (of: (day: (typeof ahead)[number]) => number): number => ahead.reduce((all, day) => all + of(day), 0);
  const each = (answers: number, count: number, assumed: number): number => (count > 0 ? answers / count : assumed) * seconds;
  const reviews = sum(({ cards: day }) => day.due + day.late);
  const reviewAnswers = sum(({ answers }) => answers.due + answers.late);
  const fresh = sum(({ cards: day }) => day.fresh);
  const freshAnswers = sum(({ answers }) => answers.fresh);
  const perReview = each(reviewAnswers, reviews, 1.2);
  const perNew = each(freshAnswers, fresh, 2);

  const inMinutes = (answers: number): number => (answers * seconds) / 60;
  const load = ahead.map(({ answers }, day): GoalDayLoad => ({
    studied: studied(day),
    due: inMinutes(answers.due),
    late: inMinutes(answers.late),
    fresh: inMinutes(answers.fresh),
  }));
  const part = studied(0) ? partToday(study, terms, newPerDay, { review: perReview, fresh: perNew }, paceOn(0, need)) : null;
  if (part && load.length > 0) {
    load[0] = { studied: true, due: (part.due * perReview) / 60, late: (part.late * perReview) / 60, fresh: (part.fresh * perNew) / 60 };
  }
  const open = load.filter((day) => day.studied);
  // A day already begun holds only its rest, so it would pull the average down.
  const begun = study.learnedToday + study.reviewedToday.length > 0 && studied(0);
  const whole = (begun && open.length > 1 ? open.slice(1) : open).map(minutesOf);

  const standing = following.map((run) => run.standing(days));
  const seen = Math.min(cards, Math.round(cards - unseen));
  const freshDays = ahead.slice(0, lastNew + 1).flatMap(({ cards: day }, index) => (studied(index) ? [day.fresh] : []));
  // The last of these days only holds the rest, which would pull the average down.
  const fullDays = freshDays.length > 1 ? freshDays.slice(0, -1) : freshDays;
  const newOnAverage = Math.round(fullDays.reduce((all, fresh) => all + fresh, 0) / Math.max(1, fullDays.length));
  const mastered = Math.min(cards, mean((index) => standing[index].mastered));
  const strong = Math.min(cards, mean((index) => standing[index].strong));
  const mature = Math.min(cards, mean((index) => standing[index].mature));
  return {
    terms: byLevel ? { ...terms, targetDate: dateAfter(today, Math.max(1, days)) } : terms,
    days: byLevel ? Math.max(1, days) : horizon,
    newPerDay,
    newOnAverage: Math.abs(newOnAverage - newPerDay) <= 1 ? newPerDay : newOnAverage,
    cards,
    seen,
    levelShare: study.levelShare,
    remembered: Math.min(cards, mean((index) => standing[index].remembered)),
    levels: { young: Math.max(0, seen - mature), mature: Math.max(0, mature - strong), strong: Math.max(0, strong - mastered), mastered },
    averageMinutes: whole.length > 0 ? whole.reduce((all, minutes) => all + minutes, 0) / whole.length : 0,
    busiestMinutes: Math.max(0, ...whole),
    lastNewDate: lastNew >= 0 ? dateAfter(today, lastNew) : null,
    caughtUpDate: caughtUp >= 0 ? dateAfter(today, caughtUp) : null,
    load,
    begun,
    today: part && { ...part, minutes: ((part.due + part.late) * perReview + part.fresh * perNew) / 60 },
    secondsPerAnswer: seconds,
    secondsPerReviewCard: perReview,
    secondsPerNewCard: perNew,
    reached: !byLevel || days < horizon,
  };
}

export function minutesOf(day: Pick<GoalDayLoad, "due" | "late" | "fresh">): number {
  return day.due + day.late + day.fresh;
}

/** The first index of a rising list at or after `value`. */
function lowerBound(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Today's cards by kind as the study data has them, within the goal's rules and its time. */
function partToday(
  study: GoalStudy,
  terms: GoalTerms,
  newPerDay: number,
  seconds: { review: number; fresh: number },
  pace: number
): DayCards {
  const early = lateBefore(terms.studyDays, study.today);
  const open = { ...NO_CARDS, fresh: Math.max(0, goalNeed(terms, study).need - study.learnedToday) };
  for (const { deck } of study.decks) {
    for (const card of deck.cards) {
      // A card studied today and due again today counts as done.
      if (card.dueDay >= 1 || card.lastReview >= 0) continue;
      open[card.dueDay < early ? "late" : "due"]++;
    }
  }
  const done = doneToday(study, early);
  const lateDays = lateDaysLeft(terms, study.setOn, study.today);
  const wanted = wantedToday(open, done, { fill: terms.fill, lateDays, pace: Math.max(newPerDay, pace) });
  return withinSeconds(wanted, terms.fill.order, seconds, secondsLeft(terms.minutes, done, seconds));
}

function doneToday(study: GoalStudy, early: number): DayCards {
  const late = study.reviewedToday.filter((day) => day < early).length;
  return { due: study.reviewedToday.length - late, late, fresh: study.learnedToday };
}

/** Seconds of the day's limit that the cards already done leave; their expected time, so the day's part stays put. */
export function secondsLeft(minutes: number | null, done: DayCards, seconds: { review: number; fresh: number }): number {
  return minutes === null ? Infinity : minutes * 60 - (done.due + done.late) * seconds.review - done.fresh * seconds.fresh;
}

/** The goal followed at `pace` new cards a study day, or at the pace that reaches every card. */
export function planGoal(study: GoalStudy, terms: GoalTerms, pace?: number, runs?: number): GoalPlan {
  const steps = followed(study, terms, pace, runs);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export interface SolvedGoal {
  plan: GoalPlan;
  /** Every card of the goal is seen by its date, or its level is reached at all. */
  fits: boolean;
}

/** Changes that would make a goal fit; null where none does. */
export interface GoalWays {
  /** The number of new cards left to the plan again, when a fixed one is too small. */
  automatic: GoalPlan | null;
  moreTime: GoalPlan | null;
  laterDate: GoalPlan | null;
  fewerCards: GoalPlan | null;
}

export interface SolveOptions {
  runs?: number;
  /** Asked between slices of the simulation; a stale search stops and gives null. */
  current?: () => boolean;
}

/** Simulates one plan, giving the screen its turns; null once the search is stale. */
async function planned(study: GoalStudy, terms: GoalTerms, pace: number | undefined, options: SolveOptions): Promise<GoalPlan | null> {
  const steps = followed(study, terms, pace, options.runs);
  await yieldToUI();
  for (;;) {
    if (options.current && !options.current()) return null;
    const step = steps.next();
    if (step.done) return step.value;
    await yieldToUI();
  }
}

export function goalFits(plan: GoalPlan): boolean {
  return plan.terms.level !== null ? plan.reached : plan.seen >= plan.cards;
}

/** How much faster than evenly new cards may come, to use the time that reviews take later. */
const FASTER = [1, 1.25, 1.6, 2, 3] as const;

/** The plan for a goal: the calmest pace that reaches every card, or the one that sees most of them in the time there is. */
export async function solveGoal(study: GoalStudy, terms: GoalTerms, options: SolveOptions = {}): Promise<SolvedGoal | null> {
  if (terms.level !== null) return solveLevel(study, terms, options);
  const even = await planned(study, terms, undefined, options);
  if (!even) return null;
  let best = even;
  if (terms.minutes !== null && terms.fill.newCards === null) {
    for (const faster of FASTER.slice(1)) {
      if (goalFits(best)) break;
      const plan = await planned(study, terms, Math.ceil(even.newPerDay * faster), options);
      if (!plan) return null;
      if (plan.seen > best.seen) best = plan;
    }
  }
  return { plan: best, fits: goalFits(best) };
}

/** Answers a day has time for, divided by those a new card costs over the weeks after it: fast and slow ends of the search. */
const ANSWERS_PER_NEW = { fast: 3, slow: 11 } as const;
/** How much later than the fastest pace a calmer one may reach the level. */
const CALMER_LATER = 1.04;
/** Minutes a day a level is planned with when the goal sets no limit. */
export const LEVEL_MINUTES = 30;

/** Paces worth trying for a level, fastest first; the same steps for every limit, so that limits compare fairly. */
function levelPaces(answers: number, need: number): number[] {
  const fastest = Math.max(1, Math.min(need, Math.round(answers / ANSWERS_PER_NEW.fast)));
  const paces: number[] = [];
  for (let step = 1; ; step *= 1.4) {
    const pace = Math.round(step);
    if (pace >= fastest) break;
    if (pace >= answers / ANSWERS_PER_NEW.slow && pace !== paces[0]) paces.unshift(pace);
  }
  return [fastest, ...paces];
}

/** The plan for a level: the calmest pace that is hardly later than the fastest one. */
async function solveLevel(study: GoalStudy, terms: GoalTerms, options: SolveOptions): Promise<SolvedGoal | null> {
  const limited = terms.minutes === null ? { ...terms, minutes: LEVEL_MINUTES } : terms;
  const { need } = goalNeed(terms, study);
  if (terms.fill.newCards !== null || need === 0) {
    const plan = await planned(study, limited, 0, options);
    return plan && { plan, fits: goalFits(plan) };
  }
  const answers = ((limited.minutes ?? LEVEL_MINUTES) * 60) / (study.secondsPerReview ?? ASSUMED_SECONDS);
  let best: GoalPlan | null = null;
  let soonest = Infinity;
  for (const pace of levelPaces(answers, need)) {
    const plan = await planned(study, limited, pace, options);
    if (!plan) return null;
    if (best?.reached && !(plan.reached && plan.days <= soonest * CALMER_LATER)) break;
    if (best === null || plan.reached) best = plan;
    if (plan.reached) soonest = Math.min(soonest, plan.days);
  }
  return best && { plan: best, fits: goalFits(best) };
}

/** Limits worth comparing a level's with: the next shorter one and the next two longer ones. */
const LEVEL_LIMITS = [10, 15, 20, 30, 45, 60, 90, 120] as const;

export function otherLimits(minutes: number): number[] {
  const shorter = LEVEL_LIMITS.filter((limit) => limit < minutes).slice(-1);
  const longer = LEVEL_LIMITS.filter((limit) => limit > minutes);
  return [...shorter, ...longer.slice(0, 3 - shorter.length)];
}

/** Whether every card can be seen by the date in the time a day; the fastest pace answers it in one run. */
async function reaches(study: GoalStudy, terms: GoalTerms, options: SolveOptions): Promise<boolean | null> {
  const plan = await planned(study, terms, Math.ceil(goalPace(terms, study) * FASTER[FASTER.length - 1]), options);
  return plan && goalFits(plan);
}

/** The smallest of `steps + 1` rising choices that works, given that the last one does; null once the search is stale. */
async function smallest(low: number, high: number, works: (value: number) => Promise<boolean | null>): Promise<number | null> {
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const fits = await works(middle);
    if (fits === null) return null;
    if (fits) high = middle;
    else low = middle + 1;
  }
  return high;
}

/** The least time a day, in steps of five minutes, that sees every card by the date. */
async function moreTime(study: GoalStudy, terms: GoalTerms, options: SolveOptions): Promise<GoalPlan | null> {
  if (terms.minutes === null) return null;
  const free = await planned(study, { ...terms, minutes: null }, undefined, options);
  if (!free || !goalFits(free)) return null;
  const step = (minutes: number): number => Math.ceil(minutes / 5);
  const last = Math.floor(MAX_GOAL_MINUTES / 5);
  const low = Math.max(Math.floor(terms.minutes / 5) + 1, step(free.averageMinutes));
  const high = Math.min(last, Math.max(low, step(free.busiestMinutes)));
  if (low > last) return null;
  const at = (fives: number): GoalTerms => ({ ...terms, minutes: fives * 5 });
  const found = await smallest(low, high, (fives) => reaches(study, at(fives), options));
  const solved = found === null ? null : await solveGoal(study, at(found), options);
  return solved?.fits ? solved.plan : null;
}

/** The first date after the goal's that sees every card in the time a day, within 2% of the time until it. */
async function laterDate(study: GoalStudy, plan: GoalPlan, options: SolveOptions): Promise<GoalPlan | null> {
  const { terms, days, seen, cards } = plan;
  const at = (ahead: number): GoalTerms => ({ ...terms, targetDate: dateAfter(study.today, ahead) });
  const learned = Math.max(1, seen - study.seen + study.learnedToday);
  let short = days;
  let ahead = Math.min(MAX_GOAL_DAYS, Math.max(days + 1, Math.ceil((days * (learned + cards - seen)) / learned)));
  for (;;) {
    const fits = await reaches(study, at(ahead), options);
    if (fits === null) return null;
    if (fits) break;
    if (ahead >= MAX_GOAL_DAYS) return null;
    short = ahead;
    ahead = Math.min(MAX_GOAL_DAYS, Math.ceil(ahead * 1.3) + 1);
  }
  while (ahead - short > Math.max(1, Math.floor(ahead / 50))) {
    const middle = Math.floor((short + ahead) / 2);
    const fits = await reaches(study, at(middle), options);
    if (fits === null) return null;
    if (fits) ahead = middle;
    else short = middle;
  }
  const solved = await solveGoal(study, at(ahead), options);
  return solved?.fits ? solved.plan : null;
}

/** More time a day, a later date or fewer cards, each worked out so that the goal then fits. */
export async function goalWays(study: GoalStudy, solved: SolvedGoal, options: SolveOptions = {}): Promise<GoalWays | null> {
  const { plan } = solved;
  const { terms } = plan;
  const stale = (): boolean => options.current !== undefined && !options.current();
  const ways: GoalWays = { automatic: null, moreTime: null, laterDate: null, fewerCards: null };
  if (terms.level !== null) return ways;
  if (terms.fill.newCards !== null) {
    const free = await solveGoal(study, { ...terms, fill: { ...terms.fill, newCards: null } }, options);
    if (free?.fits) ways.automatic = free.plan;
  }
  ways.moreTime = await moreTime(study, terms, options);
  if (stale()) return null;
  ways.laterDate = await laterDate(study, plan, options);
  if (stale()) return null;
  ways.fewerCards = await fewerCards(study, plan, options);
  return stale() ? null : ways;
}

/** The first cards that can be seen by the date in the time a day. */
async function fewerCards(study: GoalStudy, { terms, seen }: GoalPlan, options: SolveOptions): Promise<GoalPlan | null> {
  for (const share of [1, 0.97, 0.93]) {
    // A round number reads as a choice; a small one is kept exact.
    const count = Math.floor(seen * share);
    const cards = count >= 100 ? Math.floor(count / 10) * 10 : count;
    if (cards <= study.seen) return null;
    const solved = await solveGoal(study, { ...terms, cards }, options);
    if (!solved || solved.fits) return solved && solved.plan;
  }
  return null;
}
