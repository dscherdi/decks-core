import type { Translations } from "../i18n/locales/en";
import { formatMessage } from "../i18n/message";
import { dateAfter, daysBetween, MAX_GOAL_MINUTES, weekdayOf, type GoalPlan, type GoalWeek } from "../services/goal-planner";
import type { GoalEntry } from "../services/goal-progress";
import type { TreeNode } from "./deck-tree";
import { scopeOfTreeNode } from "./stats-scope";

/** Weekdays as a goal's form lists them, from Monday. */
export const WEEK_FROM_MONDAY: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

/** The choices for minutes a day; a goal's own number joins them when it is another one. */
const MINUTE_CHOICES: readonly number[] = [5, 10, 15, 20, 30, 45, 60, 90, 120];

export function minuteChoices(current: number | null): number[] {
  const all = current === null || MINUTE_CHOICES.includes(current) ? [...MINUTE_CHOICES] : [...MINUTE_CHOICES, current];
  return all.sort((a, b) => a - b);
}

/** The date at midday, so no clock change moves it to another day. */
function dateOf(date: string): Date {
  return new Date(`${date}T12:00:00`);
}

/** A goal's date as "12 Feb". */
export function goalDate(date: string, locale: string): string {
  return dateOf(date).toLocaleDateString(locale, { day: "numeric", month: "short" });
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
  /** "Analysis I by 12 Feb", the name alone once the date is over. */
  title: string;
  date: string;
  /** "in 52 days", or the date once it is over. */
  when: string;
  seen: string;
  /** Minutes today's part takes or still takes; null before the plan was worked out. */
  time: string | null;
  /** The next study day's part. */
  next: string | null;
  /** What to know instead of "on track"; null when it is. */
  news: string | null;
}

export function goalText(entry: GoalEntry, today: string, t: Translations["goals"], locale: string): GoalText {
  const number = new Intl.NumberFormat(locale);
  const fill = (template: string, params: Record<string, string | number>): string => formatMessage(template, params, locale);
  const passed = entry.day === "passed";
  const date = goalDate(entry.goal.targetDate, locale);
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

  return {
    title: passed ? entry.name : fill(t.byDate, { name: entry.name, date }),
    date,
    when: passed ? date : goalWhen(entry.daysLeft, locale),
    seen: fill(t.seen, { seen: number.format(entry.seen), total }),
    time:
      entry.minutes === null
        ? null
        : fill(entry.studiedToday ? t.leftToday : t.aboutToday, { minutes: number.format(shownMinutes(entry.minutes)) }),
    next,
    news,
  };
}
