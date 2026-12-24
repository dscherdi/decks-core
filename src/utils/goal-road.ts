import type { Translations } from "../i18n/locales/en";
import { formatMessage } from "../i18n/message";
import type { DayCards } from "../services/goal-days";
import { dateAfter, daysBetween, minutesOf, weekdayOf, type GoalPlan } from "../services/goal-planner";
import { goalDate, levelName, shownMinutes } from "./goal-view";

/** Minutes of an average study day in one bar's days, by kind. */
export interface RoadBar {
  /** The first and last day the bar stands for. */
  from: string;
  to: string;
  due: number;
  fresh: number;
  late: number;
  minutes: number;
  /** Minutes of the longest of its days. */
  longest: number;
}

export type RoadMarkKind = "caughtUp" | "seen" | "level";

/** The way to a goal's date: what a study day takes along it, and the days that matter on it. */
export interface GoalRoad {
  unit: "day" | "week" | "month";
  bars: RoadBar[];
  /** Minutes the chart's full height stands for. */
  top: number;
  /** The most minutes a day, where the plan comes near it; null otherwise. */
  limit: number | null;
  /** Each with its place along the axis, from 0 to 1. */
  marks: { kind: RoadMarkKind; date: string; at: number }[];
  /** The first day of each month to name on the axis, with its bar's middle. */
  months: { date: string; at: number }[];
}

/** Days up to which each day has its bar, and those up to which each week has one. */
const DAY_BARS = 21;
const WEEK_BARS = 140;
/** The share of the limit the longest day has to reach for its line to be drawn. */
const NEAR_LIMIT = 0.55;
/** Room above the highest bar for its number, where no limit line is drawn. */
const HEADROOM = 1.18;
/** Month names keep this much of the width apart, and clear of the date at the end. */
const MONTH_GAP = 0.09;
const MONTH_END = 0.84;

/** The day a bar starts on that holds `date`. */
function barStart(date: string, unit: GoalRoad["unit"]): string {
  if (unit === "day") return date;
  if (unit === "month") return `${date.slice(0, 8)}01`;
  return dateAfter(date, -((weekdayOf(date) + 6) % 7));
}

/** The plan's days as the bars of a chart; null for one that is over at once. */
export function goalRoad(plan: Pick<GoalPlan, "terms" | "load" | "lastNewDate" | "caughtUpDate">, today: string): GoalRoad | null {
  const { load, terms } = plan;
  if (load.length < 2) return null;
  const unit = load.length <= DAY_BARS ? "day" : load.length <= WEEK_BARS ? "week" : "month";
  const bars: (RoadBar & { studied: number })[] = [];
  let start = "";
  load.forEach((day, ahead) => {
    const date = dateAfter(today, ahead);
    const from = barStart(date, unit);
    if (from !== start) {
      start = from;
      bars.push({ from: date, to: date, due: 0, fresh: 0, late: 0, minutes: 0, longest: 0, studied: 0 });
    }
    const bar = bars[bars.length - 1];
    bar.to = date;
    if (!day.studied) return;
    bar.studied++;
    bar.due += day.due;
    bar.fresh += day.fresh;
    bar.late += day.late;
    bar.longest = Math.max(bar.longest, minutesOf(day));
  });
  const averaged = bars.map(({ studied, ...bar }): RoadBar => {
    const share = 1 / Math.max(1, studied);
    const kinds = { due: bar.due * share, fresh: bar.fresh * share, late: bar.late * share };
    return { ...bar, ...kinds, minutes: minutesOf(kinds) };
  });
  const highest = Math.max(...averaged.map((bar) => bar.minutes));
  const longest = Math.max(...averaged.map((bar) => bar.longest));
  const limit = terms.minutes !== null && longest >= terms.minutes * NEAR_LIMIT ? terms.minutes : null;

  const at = (date: string): number => {
    const index = averaged.findIndex((bar) => date <= bar.to);
    if (index < 0) return 1;
    const bar = averaged[index];
    return (index + (daysBetween(bar.from, date) + 0.5) / (daysBetween(bar.from, bar.to) + 1)) / averaged.length;
  };
  const marks: GoalRoad["marks"] = [];
  if (plan.caughtUpDate && plan.caughtUpDate > today) marks.push({ kind: "caughtUp", date: plan.caughtUpDate, at: at(plan.caughtUpDate) });
  if (terms.level !== null) marks.push({ kind: "level", date: terms.targetDate, at: 1 });
  else if (plan.lastNewDate) marks.push({ kind: "seen", date: plan.lastNewDate, at: at(plan.lastNewDate) });

  return { unit, bars: averaged, top: Math.max(0.01, limit === null ? highest * HEADROOM : Math.max(limit, highest)), limit, marks, months: monthsOf(averaged) };
}

function monthsOf(bars: readonly RoadBar[]): GoalRoad["months"] {
  const named = new Set([bars[0].from.slice(0, 7)]);
  const months: GoalRoad["months"] = [];
  let last = 0;
  bars.slice(1, -1).forEach((bar, index) => {
    const month = bar.to.slice(0, 7);
    if (named.has(month)) return;
    named.add(month);
    const at = (index + 1.5) / bars.length;
    if (at - last <= MONTH_GAP || at >= MONTH_END) return;
    last = at;
    months.push({ date: `${month}-01`, at });
  });
  return months;
}

/** The kinds of a day's cards in the order the bars stack them, from the bottom up. */
export const PART_KINDS: readonly (keyof DayCards)[] = ["due", "fresh", "late"];

/** The gap between two parts of a bar, in pixels. */
const PART_GAP = 2;

/** A bar's parts from the top down, in pixels of a chart `height` high; slivers are left out, but never the whole bar. */
export function roadParts(bar: RoadBar, top: number, height: number): { kind: keyof DayCards; height: number }[] {
  const all = PART_KINDS.map((kind) => ({ kind, height: (bar[kind] / top) * height })).reverse();
  const parts = all.filter((part) => part.height >= PART_GAP);
  if (parts.length === 0) {
    const largest = all.reduce((most, part) => (part.height > most.height ? part : most));
    return largest.height > 0 ? [{ kind: largest.kind, height: PART_GAP }] : [];
  }
  return parts.map((part, index) => (index === 0 ? part : { ...part, height: Math.max(1.5, part.height - PART_GAP) }));
}

/** Room between two names on the axis, as a share of its width. */
const NAME_GAP = 0.02;
/** How much wider the bold "Now" runs than a month's name. */
const BOLD = 1.35;

/** About how much of the axis a name takes. */
function nameWidth(text: string): number {
  return [...text].reduce((sum, letter) => sum + (letter > "\u2e80" ? 0.039 : /\p{Script=Cyrillic}/u.test(letter) ? 0.026 : 0.021), 0);
}

/** A chart's texts, ready to show. */
export interface RoadView {
  title: string;
  /** What the chart shows, for a screen reader. */
  label: string;
  end: string;
  limit: string | null;
  marks: { kind: RoadMarkKind; text: string; date: string; at: number }[];
  months: { name: string; at: number }[];
  bars: { when: string; minutes: string; load: string; longest: string; parts: { kind: keyof DayCards; name: string; minutes: string }[] }[];
}

export function roadView(road: GoalRoad, plan: Pick<GoalPlan, "terms" | "levelShare">, today: string, words: Translations, locale: string): RoadView {
  const t = words.goals;
  const number = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: "percent" });
  const say = (template: string, params: Record<string, string>): string => formatMessage(template, params, locale);
  const minutesText = (minutes: number): string => number.format(minutes > 0 ? shownMinutes(minutes) : 0);
  const { targetDate, level } = plan.terms;
  const end = goalDate(targetDate, locale, today);
  const title = say(t.way, { date: end });
  const range = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" });
  const at = (date: string): Date => new Date(`${date}T12:00:00Z`);
  const month = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
  const names: Record<keyof DayCards, string> = { due: t.dueCards, fresh: t.newCards, late: t.lateCards };
  const marks: Record<RoadMarkKind, string> = {
    caughtUp: t.caughtUp,
    seen: t.allSeenThen,
    level: level === null ? "" : say(t.onLevel, { share: percent.format(plan.levelShare), level: levelName(level, words) }),
  };
  const bars = road.bars.map((bar): RoadView["bars"][number] => ({
    when: bar.from === bar.to ? range.format(at(bar.from)) : range.formatRange(at(bar.from), at(bar.to)),
    minutes: minutesText(bar.minutes),
    load: bar.longest > 0 ? say(t.aDay, { minutes: minutesText(bar.minutes) }) : t.noStudyDays,
    longest: say(t.longestDay, { minutes: minutesText(bar.longest) }),
    parts: PART_KINDS.map((kind) => ({ kind, name: names[kind], minutes: say(t.minutesToday, { minutes: minutesText(bar[kind]) }) })),
  }));
  return {
    title,
    label: `${title}: ${bars[0].when}, ${bars[0].load}; ${bars[bars.length - 1].when}, ${bars[bars.length - 1].load}`,
    end,
    limit: road.limit === null ? null : say(t.atMostLine, { minutes: number.format(road.limit) }),
    marks: road.marks.map(({ kind, date, at: place }) => ({ kind, text: marks[kind], date: goalDate(date, locale, today), at: place })),
    months: road.months
      .map(({ date, at: place }) => ({ name: month.format(at(date)), at: place }))
      .filter(({ name, at: place }) => {
        const room = nameWidth(name) / 2 + NAME_GAP;
        return place - room > nameWidth(t.now) * BOLD && place + room < 1 - nameWidth(end);
      }),
    bars,
  };
}
