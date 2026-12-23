import type { Translations } from "../i18n/locales/en";
import { formatMessage } from "../i18n/message";
import { dateAfter, daysBetween, MAX_GOAL_DAYS, MAX_GOAL_MINUTES, weekdayOf, type GoalPlan, type GoalWeek, type SolvedGoal } from "../services/goal-planner";
import type { GoalCover } from "../services/goal-cover";
import { goalSession, type GoalEntry, type GoalsToday } from "../services/goal-progress";
import type { TreeNode } from "./deck-tree";
import { studyDayKey } from "./date-utils";
import { scopeOfTreeNode } from "./stats-scope";

/** Weekdays as a goal's form lists them, from Monday. */
export const WEEK_FROM_MONDAY: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

/** The choices for minutes a day; a goal's own number joins them when it is another one. */
const MINUTE_CHOICES: readonly number[] = [5, 10, 15, 20, 30, 45, 60, 90, 120];

/** From the least time that works, named exactly when the shortest choices fall away. */
export function minuteChoices(current: number | null, least = 1): number[] {
  const all = new Set(MINUTE_CHOICES.filter((minutes) => minutes >= least));
  if (least > MINUTE_CHOICES[0]) all.add(least);
  if (current !== null) all.add(current);
  return [...all].sort((a, b) => a - b);
}

/** Why the shortest times a day are not offered; null when they all are. */
export function goalLeastText(
  solved: Pick<SolvedGoal, "least"> & { full: Pick<GoalPlan, "newPerDay"> },
  t: Translations["goals"],
  locale: string
): string | null {
  if (solved.least <= MINUTE_CHOICES[0]) return null;
  const minutes = new Intl.NumberFormat(locale).format(solved.least);
  return formatMessage(solved.full.newPerDay > 0 ? t.leastNew : t.leastReviews, { minutes }, locale);
}

/** The date at midday, so no clock change moves it to another day. */
function dateOf(date: string): Date {
  return new Date(`${date}T12:00:00`);
}

/** A date this near needs no year, even past the turn of one. */
const NEAR_DAYS = 300;

/** A goal's date as "12 Feb", with its year when it is far from `today`, or from now. */
export function goalDate(date: string, locale: string, today?: string): string {
  const from = today ?? studyDayKey(new Date(), 0);
  const ahead = daysBetween(from, date);
  const plain = date.slice(0, 4) === from.slice(0, 4) || (ahead > 0 && ahead < NEAR_DAYS);
  return whole(dateOf(date).toLocaleDateString(locale, { day: "numeric", month: "short", ...(plain ? {} : { year: "numeric" }) }));
}

export function goalWeekday(date: string, locale: string): string {
  return dateOf(date).toLocaleDateString(locale, { weekday: "long" });
}

/** Days from today in words: "today", "tomorrow", "in 52 days". */
export function goalWhen(days: number, locale: string): string {
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day");
}

/** The short and full names of the weekdays, by `Date.getDay()` number. */
export function weekdayNames(locale: string): { short: string; long: string }[] {
  const short = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const long = new Intl.DateTimeFormat(locale, { weekday: "long" });
  return Array.from({ length: 7 }, (_, day) => {
    // 2024-01-07 was a Sunday, so index 0 lines up with Date#getDay.
    const date = new Date(2024, 0, 7 + day, 12);
    return { short: short.format(date), long: long.format(date) };
  });
}

/** Minutes as shown: whole, and never none while there is something to do. */
export function shownMinutes(minutes: number): number {
  return Math.max(1, Math.round(minutes));
}

export interface WeekBar {
  /** Percent of the busiest week. */
  fresh: number;
  review: number;
}

export function weekBars(weeks: readonly GoalWeek[]): WeekBar[] {
  const peak = Math.max(0.01, ...weeks.map((week) => week.newMinutes + week.reviewMinutes));
  return weeks.map((week) => ({ fresh: (week.newMinutes / peak) * 100, review: (week.reviewMinutes / peak) * 100 }));
}

/** Weeks a chart shows before it turns to months. */
const MAX_WEEK_BARS = 26;

/** The plan's load as its chart shows it: by week, or by month for a goal far ahead. */
export function goalSpans(plan: Pick<GoalPlan, "weeks" | "months">): { unit: "week" | "month"; spans: readonly GoalWeek[] } {
  return plan.weeks.length > MAX_WEEK_BARS ? { unit: "month", spans: plan.months } : { unit: "week", spans: plan.weeks };
}

/** The scope a goal set on a deck list row has; null for rows that can't have one. */
export function goalScopeOf(node: Pick<TreeNode, "id" | "kind" | "section" | "fileDeck" | "customDeck">): string | null {
  if (node.kind === "section" || node.customDeck || node.fileDeck?.archivedAt) return null;
  return scopeOfTreeNode(node);
}

/** Whether any chosen weekday falls between today and the date, the date itself left out. */
export function hasStudyDay(today: string, date: string, days: readonly number[]): boolean {
  const ahead = daysBetween(today, date);
  return Array.from({ length: Math.max(0, Math.min(7, ahead)) }, (_, i) => (weekdayOf(today) + i) % 7).some((day) => days.includes(day));
}

/** What keeps a goal from being planned, each named by the text that says so. */
export type GoalProblem = "badDate" | "pastDate" | "farDate" | "noDays";

/** The first thing wrong with a goal's date and weekdays; an unfinished or impossible date reads as an empty one. */
export function goalProblem(today: string, date: string, days: readonly number[]): GoalProblem | null {
  const ahead = daysBetween(today, date);
  if (Number.isNaN(ahead)) return "badDate";
  if (ahead < 1) return "pastDate";
  if (ahead > MAX_GOAL_DAYS) return "farDate";
  return hasStudyDay(today, date, days) ? null : "noDays";
}

/** A plan's minutes a day in words, with the busy day when it runs longer. */
export function goalLoadText(plan: Pick<GoalPlan, "averageMinutes" | "busiestMinutes">, t: Translations["goals"], locale: string): string {
  const number = new Intl.NumberFormat(locale);
  const average = shownMinutes(plan.averageMinutes);
  const busy = shownMinutes(plan.busiestMinutes);
  return busy > average
    ? formatMessage(t.loadBusy, { minutes: number.format(average), busy: number.format(busy) }, locale)
    : formatMessage(t.load, { minutes: number.format(average) }, locale);
}

/** What a set goal says about itself. */
export interface GoalText {
  /** "12 Feb". */
  date: string;
  /** "Until 12 Feb", the date alone once it is over. */
  until: string;
  /** "by 12 Feb", the date alone once it is over. */
  by: string;
  /** "in 52 days", or the date once it is over. */
  when: string;
  /** Today's part: "14 of 30 today", "Done for today", or that nothing is asked. */
  today: string;
  /** Minutes today's part takes or still takes; null with nothing left, or before the plan was worked out. */
  time: string | null;
  /** One line for a row: what is left and by when. */
  line: string;
  /** The next study day's part. */
  next: string | null;
  /** "216 of 640". */
  seen: string;
  seenShare: string;
  /** Share of the cards remembered on the date if nothing more were studied; null until it was worked out. */
  kept: string | null;
  /** How much of it all was seen and would be kept. */
  sum: string;
  /** What the plan comes to while it holds; null when `news` says otherwise. */
  onTrack: string | null;
  /** What to know instead of "on track"; null when it is. */
  news: string | null;
  /** The button's text; null with nothing to start. */
  action: string | null;
}

export function goalText(entry: GoalEntry, today: string, t: Translations["goals"], locale: string): GoalText {
  const number = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: "percent" });
  const fill = (template: string, params: Record<string, string | number>): string => formatMessage(template, params, locale);
  const passed = entry.day === "passed";
  const date = goalDate(entry.goal.targetDate, locale, today);
  const total = number.format(entry.cards);

  let next: string | null = null;
  if (entry.next) {
    const { days, newCards, due } = entry.next;
    const day = days === 1 ? goalWhen(1, locale) : goalWeekday(dateAfter(today, days), locale);
    const text = fill(t.nextDay, { day, fresh: number.format(newCards), due: number.format(due) });
    next = text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
  }

  let news: string | null = null;
  if (entry.status === "tooLittleTime") {
    news = fill(t.stayUnseen, { minutes: number.format(entry.goal.minutes ?? 0), unseen: number.format(entry.unseen), total });
    const needed = Math.ceil(entry.minutesForAll);
    if (needed <= MAX_GOAL_MINUTES) news += ` ${fill(t.reachAll, { minutes: number.format(needed) })}`;
  } else if (entry.status === "missed") {
    const values = { count: entry.missed, now: number.format(entry.newPerDay), before: number.format(entry.paceBefore), total, date };
    news = fill(entry.newPerDay > entry.paceBefore ? t.missedMore : t.missedSame, values);
  }

  const by = passed ? date : whole(fill(t.byDay, { date }));
  const time =
    entry.day !== "open" || entry.minutes === null
      ? null
      : whole(fill(entry.studiedToday ? t.minutesLeft : t.minutesToday, { minutes: number.format(shownMinutes(entry.minutes)) }));
  const part = {
    open: entry.studiedToday
      ? fill(t.countToday, { done: number.format(entry.done), total: number.format(entry.today) })
      : fill(t.cardsToday, { count: entry.today }),
    done: t.doneToday,
    off: t.dayOff,
    passed: entry.seen >= entry.cards ? fill(t.overAll, { total }) : fill(t.overSeen, { seen: number.format(entry.seen), total }),
  }[entry.day];
  const line = {
    open: joined(time, by),
    done: joined(t.doneShort, by),
    off: joined(t.dayOff, by),
    passed: part,
  }[entry.day];
  const seenShare = percent.format(entry.cards > 0 ? entry.seen / entry.cards : 0);
  const kept = entry.kept === null ? null : percent.format(entry.kept);
  const startable = goalSession(entry) !== null;

  return {
    date,
    until: passed ? date : fill(t.until, { date }),
    by,
    when: passed ? date : goalWhen(entry.daysLeft, locale),
    today: part,
    time,
    line,
    next,
    seen: fill(t.ofCards, { seen: number.format(entry.seen), total }),
    seenShare,
    kept,
    sum: kept === null || passed ? fill(t.seenShare, { percent: seenShare }) : fill(t.seenKept, { seen: seenShare, kept }),
    onTrack: news || passed ? null : entry.remembered === null ? t.onTrack : fill(t.onTrackFor, { percent: percent.format(entry.remembered) }),
    news,
    action: passed ? t.newDate : !startable ? null : entry.day !== "open" ? t.ahead : entry.studiedToday ? t.resume : t.start,
  };
}

/** A fact that never breaks across lines: "by 12 Feb", "4 min left". */
function whole(text: string): string {
  return text.replace(/ /g, "\u00a0");
}

/** Short facts on one line, the missing ones left out. */
function joined(...parts: (string | null)[]): string {
  return parts.filter((part) => part !== null).join(" · ");
}

/** Every goal's day in one line, for the folded list: "31 of 157 today · 21 min left". */
export function goalsTodayText(sum: GoalsToday, entries: readonly GoalEntry[], t: Translations["goals"], locale: string): string {
  if (sum.today === 0) return entries.some((entry) => entry.day === "done") ? t.doneToday : entries.some((entry) => entry.day === "off") ? t.dayOff : "";
  if (sum.done >= sum.today) return t.doneToday;
  const number = new Intl.NumberFormat(locale);
  const started = sum.done > 0;
  const part = started
    ? formatMessage(t.countToday, { done: number.format(sum.done), total: number.format(sum.today) }, locale)
    : formatMessage(t.cardsToday, { count: sum.today }, locale);
  if (sum.minutes === null) return part;
  return joined(part, formatMessage(started ? t.minutesLeft : t.minutesToday, { minutes: number.format(shownMinutes(sum.minutes)) }, locale));
}

/** What a goal covers, in words: "Folder · 3 decks", or the course a single deck belongs to. */
export function goalCoverText(cover: GoalCover, t: Translations, locale: string): string {
  const kinds = t.modals.aiGenerator;
  if (cover.kind === "deck") return cover.course ?? kinds.deck;
  const kind = cover.kind === "folder" ? kinds.folder : cover.kind === "tag" ? kinds.tag : cover.kind === "package" ? t.deckList.tabDirectory : null;
  return joined(kind, formatMessage(t.statistics.screen.scopeDecks, { count: cover.deckIds.length }, locale));
}
