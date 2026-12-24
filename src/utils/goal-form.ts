import { NEW_CARD_ORDERS, type NewCardOrder } from "../database/types";
import type { Translations } from "../i18n/locales/en";
import { formatMessage } from "../i18n/message";
import {
  ASSUMED_SECONDS,
  dateAfter,
  LEVEL_MINUTES,
  lateBefore,
  lateDaysLeft,
  type GoalPlan,
  type GoalStudy,
  type GoalWays,
} from "../services/goal-planner";
import {
  DAY_ORDERS,
  DEFAULT_GOAL_FILL,
  DEFAULT_LEVEL_SHARE,
  EVERY_WEEKDAY,
  GOAL_LEVELS,
  LATE_DAYS,
  LONGEST_LATE_DAYS,
  type GoalFill,
  type GoalLevel,
  type GoalTerms,
} from "../services/study-goal";
import { goalDate, goalProblem, goalWhen, levelName, shownMinutes, type GoalProblem } from "./goal-view";

/** A new goal starts a month ahead, so a plan shows before anything is picked. */
const FIRST_DAYS = 30;

/** What a goal's form holds; the date and the level each stay while the other one is looked at. */
export interface GoalDraft {
  by: "date" | "level";
  date: string;
  level: GoalLevel;
  levelShare: number;
  studyDays: readonly number[];
  /** Null is no limit; a level is then planned with `LEVEL_MINUTES`. */
  minutes: number | null;
  cards: number | null;
  fill: GoalFill;
}

export function newGoalDraft(today: string): GoalDraft {
  return {
    by: "date",
    date: dateAfter(today, FIRST_DAYS),
    level: "mature",
    levelShare: DEFAULT_LEVEL_SHARE,
    studyDays: EVERY_WEEKDAY,
    minutes: null,
    cards: null,
    fill: DEFAULT_GOAL_FILL,
  };
}

export function goalDraft(goal: GoalTerms, today: string): GoalDraft {
  const { targetDate, level, levelShare, studyDays, minutes, cards, fill } = goal;
  const first = newGoalDraft(today);
  return {
    by: level === null ? "date" : "level",
    date: targetDate > today ? targetDate : first.date,
    level: level ?? first.level,
    levelShare,
    studyDays,
    minutes,
    cards,
    fill,
  };
}

/** The terms a form asks for; a level's date is only known once its plan is worked out. */
export function draftTerms({ by, date, level, levelShare, studyDays, minutes, cards, fill }: GoalDraft): GoalTerms {
  if (by === "date") return { targetDate: date, level: null, levelShare, studyDays, minutes, cards, fill };
  const lateDays = fill.lateDays ?? LONGEST_LATE_DAYS;
  return { targetDate: date, level, levelShare, studyDays, minutes: minutes ?? LEVEL_MINUTES, cards, fill: { ...fill, lateDays } };
}

/** What keeps a form's terms from being planned; null when nothing does. */
export function draftProblem(today: string, { by, date, studyDays }: GoalDraft): GoalProblem | "noWeekday" | null {
  if (by === "date") return goalProblem(today, date, studyDays);
  return studyDays.length > 0 ? null : "noWeekday";
}

/** The choices for the most minutes a day; a goal's own number joins them when it is another one. */
const MINUTE_CHOICES: readonly number[] = [5, 10, 15, 20, 30, 45, 60, 90, 120];

export function minuteChoices(current: number | null, least = 1): number[] {
  const all = new Set(MINUTE_CHOICES.filter((minutes) => minutes >= least));
  if (current !== null) all.add(current);
  if (all.size === 0) all.add(least);
  return [...all].sort((a, b) => a - b);
}

/** Minutes one card takes on average, below which no day is worth planning. */
export function leastMinutes(plan: Pick<GoalPlan, "secondsPerReviewCard" | "secondsPerNewCard"> | null): number {
  return plan ? Math.ceil(Math.max(plan.secondsPerReviewCard, plan.secondsPerNewCard) / 60) : 1;
}

/** The limit a new goal starts with: some room above a usual day; none before there are usual days. */
export function firstMinutes({ usualMinutes }: Pick<GoalStudy, "usualMinutes">): number | null {
  if (usualMinutes === null) return null;
  return MINUTE_CHOICES.find((minutes) => minutes >= usualMinutes * 1.5) ?? null;
}

/** Cards of a goal that a planned study day has passed over. */
export function lateWaiting(study: Pick<GoalStudy, "decks" | "today">, studyDays: readonly number[]): number {
  const before = lateBefore(studyDays, study.today);
  return study.decks.reduce((sum, { deck }) => sum + deck.cards.filter((card) => card.lastReview < 0 && card.dueDay < before).length, 0);
}

export type FillKey = "newCards" | "dueCards" | "lateCards" | "order" | "decks" | "newOrder";

/** One choice about how the days are filled, ready to show. */
export interface FillRow {
  key: FillKey;
  part: "much" | "order";
  name: string;
  note: string | null;
  value: string;
  options: { value: string; label: string }[];
}

const NEW_CHOICES: readonly number[] = [5, 10, 15, 20, 30, 40, 50, 75, 100];
const DUE_CHOICES: readonly number[] = [20, 50, 100, 150, 200, 300];
const AUTOMATIC = "";
const KEEP_ORDER = "own";

function withOwn(choices: readonly number[], own: number | null): number[] {
  return [...new Set(own === null ? choices : [...choices, own])].sort((a, b) => a - b);
}

export function fillRows(draft: GoalDraft, study: GoalStudy, plan: GoalPlan | null, t: Translations, locale: string): FillRow[] {
  const g = t.goals;
  const number = new Intl.NumberFormat(locale);
  const say = (template: string, params: Record<string, string | number>): string => formatMessage(template, params, locale);
  const terms = draftTerms(draft);
  const { fill } = terms;
  const late = lateWaiting(study, terms.studyDays);
  const lateDays = Math.max(1, lateDaysLeft(terms, study.setOn, study.today));
  const automatic = plan && plan.terms.fill.newCards === null ? say(g.automatic, { count: number.format(plan.newOnAverage) }) : g.automaticPlain;
  const orders: Record<NewCardOrder, string> = {
    note: t.config.newCardOrderNote,
    created: t.config.newCardOrderCreated,
    random: t.config.newCardOrderRandom,
  };
  const notes: Record<NewCardOrder, string> = { note: g.newFromNote, created: g.newFromAdded, random: g.newFromRandom };
  const newOrder = fill.newOrder ?? study.newOrder;
  const kinds = [g.orderDue, g.orderLate, g.orderNew];

  const rows: FillRow[] = [
    {
      key: "newCards",
      part: "much",
      name: g.newCards,
      note: fill.newCards !== null ? g.newFixed : draft.by === "date" ? g.newNeeded : g.newPossible,
      value: fill.newCards === null ? AUTOMATIC : String(fill.newCards),
      options: [
        { value: AUTOMATIC, label: automatic },
        ...withOwn(NEW_CHOICES, fill.newCards).map((count) => ({ value: String(count), label: number.format(count) })),
      ],
    },
    {
      key: "dueCards",
      part: "much",
      name: g.dueCards,
      note: g.dueNote,
      value: fill.dueCards === null ? AUTOMATIC : String(fill.dueCards),
      options: [
        { value: AUTOMATIC, label: g.allOfThem },
        ...withOwn(DUE_CHOICES, fill.dueCards).map((count) => ({ value: String(count), label: say(g.atMostLine, { minutes: number.format(count) }) })),
      ],
    },
    {
      key: "lateCards",
      part: "much",
      name: g.lateCards,
      note: late === 0 ? g.lateNone : say(g.lateNote, { count: late, perDay: number.format(Math.ceil(late / lateDays)) }),
      value: String(fill.lateDays),
      options: LATE_DAYS.filter((days) => days !== null || draft.by === "date").map((days) => ({
        value: String(days),
        label: days === null ? g.lateUntil : days === 0 ? g.lateAtOnce : say(g.lateWeeks, { weeks: days / 7 }),
      })),
    },
    {
      key: "order",
      part: "order",
      name: g.first,
      note: null,
      value: fill.order.join(),
      options: DAY_ORDERS.map((order, index) => ({ value: order.join(), label: kinds[index] })),
    },
  ];
  if (study.decks.length > 1) {
    rows.push({
      key: "decks",
      part: "order",
      name: g.decks,
      note: fill.together ? g.togetherNote : g.apartNote,
      value: fill.together ? "together" : "apart",
      options: [
        { value: "together", label: g.together },
        { value: "apart", label: g.apart },
      ],
    });
  }
  rows.push({
    key: "newOrder",
    part: "order",
    name: g.newCards,
    note: notes[newOrder],
    value: fill.newOrder ?? KEEP_ORDER,
    options: [
      { value: KEEP_ORDER, label: orders[study.newOrder] },
      ...NEW_CARD_ORDERS.filter((order) => order !== study.newOrder).map((order) => ({ value: order, label: orders[order] })),
    ],
  });
  return rows;
}

/** The fill after one of its rows was set to `value`. */
export function withFill(fill: GoalFill, key: FillKey, value: string): GoalFill {
  const count = value === AUTOMATIC ? null : Number(value);
  switch (key) {
    case "newCards":
      return { ...fill, newCards: count };
    case "dueCards":
      return { ...fill, dueCards: count };
    case "lateCards":
      return { ...fill, lateDays: value === "null" ? null : Number(value) };
    case "order":
      return { ...fill, order: DAY_ORDERS.find((order) => order.join() === value) ?? fill.order };
    case "decks":
      return { ...fill, together: value === "together" };
    case "newOrder":
      return { ...fill, newOrder: NEW_CARD_ORDERS.find((order) => order === value) ?? null };
  }
}

/** What stands between the parts of a list, where it is not ", ". */
const COMMAS: Readonly<Record<string, string>> = { ar: "، ", ja: "、", zh: "，", "zh-TW": "，" };

/** How the days are filled, in one line: "Late cards over 2 weeks, all decks together". */
export function fillSummary(draft: GoalDraft, decks: number, t: Translations["goals"], locale: string): string {
  const { fill } = draftTerms(draft);
  const { lateDays, newCards, together } = fill;
  const late = lateDays === null ? t.lateUntilSum : lateDays === 0 ? t.lateAtOnceSum : formatMessage(t.lateWeeksSum, { weeks: lateDays / 7 }, locale);
  const parts = [late];
  if (newCards !== null) parts.push(formatMessage(t.perDay, { count: newCards }, locale));
  if (decks > 1) parts.push(together ? t.togetherSum : t.apartSum);
  return parts.join(COMMAS[locale] ?? ", ");
}

/** What a plan comes to, in its first two lines. */
export function planHeadline(plan: GoalPlan, today: string, t: Translations["goals"], locale: string): { title: string; load: string } {
  const number = new Intl.NumberFormat(locale);
  const say = (template: string, params: Record<string, string | number>): string => formatMessage(template, params, locale);
  const { terms } = plan;
  const average = shownMinutes(plan.averageMinutes);
  const minutes = number.format(average);
  if (terms.level !== null) {
    const when = goalWhen(plan.days, locale);
    return {
      title: say(t.readyAround, { date: goalDate(terms.targetDate, locale, today) }),
      load: say(t.readyIn, { when: when.charAt(0).toLocaleUpperCase(locale) + when.slice(1), minutes }),
    };
  }
  const longest = shownMinutes(plan.busiestMinutes);
  return {
    title: plan.newPerDay > 0 ? say(plan.newOnAverage < plan.newPerDay ? t.aboutPerDay : t.perDay, { count: plan.newOnAverage }) : t.onlyReviews,
    load:
      terms.minutes !== null && average < terms.minutes
        ? say(t.loadNever, { minutes, limit: number.format(terms.minutes) })
        : terms.minutes === null && longest > average
          ? say(t.loadLongest, { minutes, longest: number.format(longest) })
          : say(t.load, { minutes }),
  };
}

/** What to say when a level takes longer than a goal may; rounded down, so it never names the share that was asked for. */
export function farText({ terms, levels, cards }: Pick<GoalPlan, "terms" | "levels" | "cards">, t: Translations, locale: string): string | null {
  const { level, minutes } = terms;
  if (level === null) return null;
  const held = heldShare(level, { levels, cards }, locale);
  const number = new Intl.NumberFormat(locale);
  return formatMessage(t.goals.levelFar, { minutes: number.format(minutes ?? LEVEL_MINUTES), held, level: levelName(level, t) }, locale);
}

/** That a level is reached before any study, with the share that is on it today. */
export function thereText({ terms, levels, cards }: Pick<GoalPlan, "terms" | "levels" | "cards">, t: Translations, locale: string): string | null {
  if (terms.level === null) return null;
  return formatMessage(t.goals.levelThere, { share: heldShare(terms.level, { levels, cards }, locale) }, locale);
}

/** The cards on `level` or above, rounded down to a whole percent. */
function heldShare(level: GoalLevel, { levels, cards }: Pick<GoalPlan, "levels" | "cards">, locale: string): string {
  const there = GOAL_LEVELS.slice(GOAL_LEVELS.indexOf(level)).reduce((sum, at) => sum + levels[at], 0);
  const share = cards > 0 ? Math.floor((there / cards) * 100 + 1e-9) / 100 : 0;
  return new Intl.NumberFormat(locale, { style: "percent" }).format(share);
}

/** The levels of the cards seen by the date, in whole percent that add up to 100; mastered only once some are. */
export function levelShares({ levels }: Pick<GoalPlan, "levels">, t: Translations): { level: GoalLevel; name: string; percent: number }[] {
  const total = GOAL_LEVELS.reduce((sum, level) => sum + levels[level], 0);
  if (total <= 0) return [];
  const shares = GOAL_LEVELS.map((level) => ({ level, name: levelName(level, t), exact: (levels[level] / total) * 100 }));
  const out = shares.map(({ level, name, exact }) => ({ level, name, percent: Math.floor(exact) }));
  const byRest = shares.map(({ exact }, index) => ({ index, rest: exact - Math.floor(exact) })).sort((a, b) => b.rest - a.rest);
  const missing = 100 - out.reduce((sum, { percent }) => sum + percent, 0);
  for (const { index } of byRest.slice(0, missing)) out[index].percent++;
  return out.filter(({ level, percent }) => level !== "mastered" || percent > 0);
}

/** Below this a first day is short enough whatever came before it. */
const SHORT_DAY = 20;
/** A long day for a learner without any history. */
const LONG_DAY = 60;

/** A first day far longer than any before it, and the limit that would spread it; null when it is no such day. */
export function longToday(
  plan: GoalPlan,
  study: GoalStudy
): { minutes: number; late: number | null; longest: number | null; use: number } | null {
  if (plan.terms.minutes !== null || plan.terms.level !== null || !plan.today) return null;
  const { minutes, late } = plan.today;
  const { longestMinutes } = study;
  if (minutes < SHORT_DAY || minutes <= (longestMinutes === null ? LONG_DAY : 1.5 * longestMinutes)) return null;
  const fives = (value: number): number => Math.max(5, Math.ceil(value / 5) * 5);
  return {
    minutes,
    late: late > 0 && late === lateWaiting(study, plan.terms.studyDays) ? late : null,
    longest: longestMinutes,
    use: Math.max(fives(longestMinutes ?? 0), fives(plan.averageMinutes * 1.2)),
  };
}

/** What is wrong with a plan that leaves cards unseen. */
export function misfitText(plan: GoalPlan, today: string, t: Translations["goals"], locale: string): { title: string; text: string } {
  const number = new Intl.NumberFormat(locale);
  const { minutes, fill, targetDate } = plan.terms;
  const tooFew = minutes === null || (fill.newCards !== null && plan.busiestMinutes < minutes);
  const percent = new Intl.NumberFormat(locale, { style: "percent" }).format(plan.remembered / Math.max(1, plan.cards));
  return {
    title: tooFew ? t.tooFew : formatMessage(t.tooMuch, { minutes: number.format(minutes) }, locale),
    text: formatMessage(
      t.unseenThen,
      { unseen: number.format(plan.cards - plan.seen), total: number.format(plan.cards), date: goalDate(targetDate, locale, today), percent },
      locale
    ),
  };
}

/** What is said under a plan that does not fit; new cards only wait in the usual order. */
export function anywayText({ terms }: Pick<GoalPlan, "terms">, t: Translations["goals"]): string {
  return terms.fill.order === DEFAULT_GOAL_FILL.order ? `${t.anywayNote} ${t.newWait}` : t.anywayNote;
}

/** What would make a goal fit, each with the plan it leads to. */
export function wayTexts(
  ways: GoalWays,
  today: string,
  t: Translations["goals"],
  locale: string
): { title: string; note: string; plan: GoalPlan }[] {
  const number = new Intl.NumberFormat(locale);
  const say = (template: string, params: Record<string, string | number>): string => formatMessage(template, params, locale);
  const date = (value: string): string => goalDate(value, locale, today);
  const seenBy = (plan: GoalPlan): string => say(t.allSeenBy, { date: date(plan.lastNewDate ?? plan.terms.targetDate) });
  const about = (plan: GoalPlan): string => say(t.load, { minutes: number.format(shownMinutes(plan.averageMinutes)) });
  const { automatic, moreTime, laterDate, fewerCards } = ways;
  const out: { title: string; note: string; plan: GoalPlan }[] = [];
  if (automatic) out.push({ title: say(t.perDay, { count: automatic.newOnAverage }), note: seenBy(automatic), plan: automatic });
  if (moreTime) {
    out.push({ title: say(t.wayTime, { minutes: number.format(moreTime.terms.minutes ?? 0) }), note: seenBy(moreTime), plan: moreTime });
  }
  if (laterDate) {
    const { targetDate, minutes } = laterDate.terms;
    const note = minutes === null ? about(laterDate) : say(t.wayDateNote, { minutes: number.format(minutes) });
    out.push({ title: say(t.laterDate, { date: date(targetDate) }), note, plan: laterDate });
  }
  if (fewerCards) {
    const { targetDate, minutes } = fewerCards.terms;
    const by = date(targetDate);
    const note =
      minutes === null
        ? say(t.wayCardsFree, { date: by, minutes: number.format(shownMinutes(fewerCards.averageMinutes)) })
        : say(t.wayCardsNote, { date: by, minutes: number.format(minutes) });
    out.push({ title: say(t.fewerCards, { count: number.format(fewerCards.cards) }), note, plan: fewerCards });
  }
  return out;
}

/** Where a plan's pace comes from. */
export function paceText(study: Pick<GoalStudy, "secondsPerReview">, t: Translations["goals"], locale: string): string {
  const number = new Intl.NumberFormat(locale);
  return study.secondsPerReview === null
    ? formatMessage(t.assumedPace, { seconds: number.format(ASSUMED_SECONDS) }, locale)
    : formatMessage(t.ownPace, { seconds: number.format(Math.max(1, Math.round(study.secondsPerReview))) }, locale);
}
