import type { Translations } from "../i18n/locales/en";
import { formatMessage } from "../i18n/message";
import type { GoalCover } from "../services/goal-cover";
import type { ChangeCause } from "../services/goal-changes";
import { dateAfter, daysBetween, MAX_GOAL_DAYS, weekdayOf } from "../services/goal-planner";
import { goalSession, type GoalEntry, type GoalsToday } from "../services/goal-progress";
import type { GoalLevel } from "../services/study-goal";
import type { TreeNode } from "./deck-tree";
import { studyDayKey } from "./date-utils";
import { scopeOfTreeNode } from "./stats-scope";

/** Weekdays as a goal's form lists them, from Monday. */
export const WEEK_FROM_MONDAY: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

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

export function levelName(level: GoalLevel, t: Translations): string {
  const { cardCountsYoung: young, cardCountsMature: mature, screen } = t.statistics;
  return { young, mature, strong: screen.levelStrong, mastered: screen.levelMastered }[level];
}

/** What a set goal says about itself. */
export interface GoalText {
  /** "12 Feb". */
  date: string;
  /** "Until 12 Feb", the date alone once it is over; for a level, when it should be reached. */
  until: string;
  /** What it is for: "by 12 Feb", or "Mature"; the date alone once it is over. */
  aim: string;
  /** The same with the day a level is expected on: "Mature, around 12 Feb". */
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
  /** What changed in the plan since the learner last saw it; null when nothing did. */
  change: GoalChangeText | null;
  /** The button's text; null with nothing to start. */
  action: string | null;
}

/** What a button under a changed plan does. */
export type GoalChangeAction = "ok" | "keep" | "edit" | "ways" | "longer";

export interface GoalChangeText {
  title: string;
  text: string;
  actions: { action: GoalChangeAction; label: string }[];
}

function changeText(entry: GoalEntry, today: string, t: Translations["goals"], locale: string): GoalChangeText | null {
  const { change, goal } = entry;
  if (!change) return null;
  const number = new Intl.NumberFormat(locale);
  const say = (template: string, params: Record<string, string | number>): string => formatMessage(template, params, locale);
  const date = (value: string): string => goalDate(value, locale, today);
  const whys = ({ missed, added, seconds }: ChangeCause): string[] => [
    ...(missed > 0 ? [say(t.missedDays, { count: missed })] : []),
    ...(added > 0 ? [say(t.addedCards, { count: added })] : []),
    ...(seconds ? [say(t.newPace, { now: number.format(Math.round(seconds.now)), before: number.format(Math.round(seconds.before)) })] : []),
  ];
  const limit = goal.minutes === null ? [] : [say(t.limitIs, { minutes: number.format(goal.minutes) })];
  const still = entry.seenBy === null ? [] : [say(t.stillSeen, { date: date(entry.seenBy) })];
  const ok = { action: "ok", label: t.ok } as const;
  const edit = { action: "edit", label: t.edit } as const;
  const texts = (title: string, lines: string[], actions: GoalChangeText["actions"]): GoalChangeText => ({ title, text: lines.join(" "), actions });
  switch (change.kind) {
    case "piled": {
      const lines = [say(t.piledNow, { minutes: number.format(shownMinutes(change.minutes)) })];
      if (change.until && goal.minutes !== null) lines.push(say(t.piledPlan, { minutes: number.format(goal.minutes), date: date(change.until) }));
      return texts(say(t.changedPiled, { count: change.cards }), lines, [ok, { action: "longer", label: t.takeLonger }]);
    }
    case "unfit":
      return texts(
        say(t.changedFit, { count: change.cards, date: date(entry.date) }),
        [...whys(change.cause), ...limit],
        [
          { action: "ways", label: t.seeWays },
          { action: "keep", label: t.keepIt },
        ]
      );
    case "date":
      return texts(say(t.changedDate, { now: date(change.now), before: date(change.before) }), whys(change.cause), [ok, edit]);
    case "pace":
      return texts(say(t.changedPace, { count: change.now, before: number.format(change.before) }), [...whys(change.cause), ...still], [ok]);
    case "time": {
      const minutes = { now: number.format(shownMinutes(change.now)), before: number.format(shownMinutes(change.before)) };
      return texts(say(t.changedTime, minutes), [...whys(change.cause), ...still], [ok, edit]);
    }
  }
}

/** `words` are the whole table: a level is called as the statistics call it. */
export function goalText(entry: GoalEntry, today: string, words: Translations, locale: string): GoalText {
  const t = words.goals;
  const number = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: "percent" });
  const fill = (template: string, params: Record<string, string | number>): string => formatMessage(template, params, locale);
  const passed = entry.day === "passed";
  const date = goalDate(entry.date, locale, today);
  const total = number.format(entry.cards);
  const { level } = entry.goal;
  const name = level === null ? null : levelName(level, words);

  let next: string | null = null;
  if (entry.next) {
    const { days, fresh, due, late } = entry.next;
    const day = days === 1 ? goalWhen(1, locale) : goalWeekday(dateAfter(today, days), locale);
    const text = fill(t.nextDay, { day, fresh: number.format(fresh), due: number.format(due + late) });
    next = text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
  }

  const change = changeText(entry, today, t, locale);
  // The message says it for now, and the row again once it was read.
  const news =
    entry.status === "tooLittleTime" && change === null ? fill(t.stayUnseen, { unseen: number.format(entry.unseen), total, date }) : null;

  const aim = name ?? (passed ? date : whole(fill(t.byDay, { date })));
  const by = name && !passed ? `${name}, ${whole(fill(t.aroundDay, { date }))}` : aim;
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
    passed: name
      ? fill(t.onLevel, { share: percent.format(entry.goal.levelShare), level: name })
      : entry.seen >= entry.cards
        ? fill(t.overAll, { total })
        : fill(t.overSeen, { seen: number.format(entry.seen), total }),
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
    until: passed ? by : fill(name ? t.readyAround : t.until, { date }),
    aim,
    by,
    when: passed ? by : goalWhen(entry.daysLeft, locale),
    today: part,
    time,
    line,
    next,
    seen: fill(t.ofCards, { seen: number.format(entry.seen), total }),
    seenShare,
    kept,
    sum: name
      ? fill(t.levelSum, { seen: seenShare, held: percent.format(entry.cards > 0 ? entry.onLevel / entry.cards : 0), level: name })
      : kept === null || passed ? fill(t.seenShare, { percent: seenShare }) : fill(t.seenKept, { seen: seenShare, kept }),
    onTrack: entry.status === "tooLittleTime" || passed ? null : entry.remembered === null || entry.goal.level !== null ? t.onTrack : fill(t.onTrackFor, { percent: percent.format(entry.remembered) }),
    news,
    change,
    action: passed ? (name ? t.newGoal : t.newDate) : !startable ? null : entry.day !== "open" ? t.ahead : entry.studiedToday ? t.resume : t.start,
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
