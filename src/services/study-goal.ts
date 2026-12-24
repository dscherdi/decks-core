import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { SqlJsValue } from "../database/sql-types";
import { NEW_CARD_ORDERS, type NewCardOrder } from "../database/types";
import type { RawDatabase } from "./FlashcardSynchronizer";
import type { StudyGoalOp } from "./SyncLog.types";

/** The levels a goal can aim for. */
export type GoalLevel = "young" | "mature" | "strong" | "mastered";
export const GOAL_LEVELS: readonly GoalLevel[] = ["young", "mature", "strong", "mastered"];

/** The shares of its cards a level can be meant for. */
export const LEVEL_SHARES: readonly number[] = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1];
export const DEFAULT_LEVEL_SHARE = 0.9;

/** The kinds of cards a day holds. */
export type DayKind = "due" | "late" | "new";

/** Days the late cards may be spread over: none, one, two or four weeks, or null for until the date. */
export const LATE_DAYS: readonly (number | null)[] = [0, 7, 14, 28, null];
/** The longest they are spread for a level, which has no date to spread them to. */
export const LONGEST_LATE_DAYS = 28;
/** The orders a day can take its kinds in. New cards never come before the due ones. */
export const DAY_ORDERS: readonly (readonly DayKind[])[] = [
  ["due", "late", "new"],
  ["late", "due", "new"],
  ["due", "new", "late"],
];

/** How a goal fills its days. */
export interface GoalFill {
  /** New cards a study day; null works the number out. */
  newCards: number | null;
  /** Due cards a study day at most, the late ones apart; null for all of them. */
  dueCards: number | null;
  /** One of `LATE_DAYS`, counted from the day the goal was set. */
  lateDays: number | null;
  /** One of `DAY_ORDERS`: what comes first, and what waits when the time is up. */
  order: readonly DayKind[];
  /** Each deck gets its share of a day; one deck after another otherwise. */
  together: boolean;
  /** Null keeps the order of the decks' own profiles. */
  newOrder: NewCardOrder | null;
}

export const DEFAULT_GOAL_FILL: GoalFill = {
  newCards: null,
  dueCards: null,
  lateDays: 14,
  order: DAY_ORDERS[0],
  together: true,
  newOrder: null,
};

/** What the learner chose: a date or a level, on which weekdays, for how long a day and how many of the cards. */
export interface GoalTerms {
  /** The local date the cards should be known on, as `YYYY-MM-DD`; for a level, the day it was expected on when set. */
  targetDate: string;
  /** Weekdays studied on, as `Date.getDay()` numbers in ascending order. */
  studyDays: readonly number[];
  /** The most minutes a study day takes; null for no limit. */
  minutes: number | null;
  /** Only this many of the cards, those already seen included; null for all of them. */
  cards: number | null;
  /** The level the cards should reach, whenever that is; null for a goal by a date. */
  level: GoalLevel | null;
  /** The share of the cards that has to be on the level, one of `LEVEL_SHARES`. */
  levelShare: number;
  fill: GoalFill;
}

/** A goal for the decks of a statistics scope: `deck:`, `folder:`, `tag:` or `pkg:`. */
export interface StudyGoal extends GoalTerms {
  scope: string;
  modified: string;
}

export const EVERY_WEEKDAY: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

/** A goal's columns, and what a copy from before levels has to give for them. */
export const STUDY_GOAL_COLUMNS = "scope, target_date, study_days, minutes, cards, modified, level, fill";
export const STUDY_GOAL_OLD_COLUMNS = "scope, target_date, study_days, minutes, cards, modified, NULL, NULL";

const TAKE_NEWER = `
  ON CONFLICT(scope) DO UPDATE SET target_date = excluded.target_date, study_days = excluded.study_days,
    minutes = excluded.minutes, cards = excluded.cards, modified = excluded.modified, level = excluded.level,
    fill = COALESCE(excluded.fill, study_goals.fill)
  WHERE excluded.modified > study_goals.modified`;

/** Newer wins, so a goal arriving late never brings back a removed one. Without a fill, the one here stays. */
export const UPSERT_STUDY_GOAL_SQL = `
  INSERT INTO study_goals (${STUDY_GOAL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)${TAKE_NEWER}`;

/** Folds the goals of an attached database in; `columns` is one of the two lists above. */
export function mergeAttachedGoalsSql(schema: string, columns: string): string {
  return `INSERT INTO study_goals (${STUDY_GOAL_COLUMNS}) SELECT ${columns} FROM ${schema}.study_goals WHERE true${TAKE_NEWER}`;
}

type GoalStore = Pick<IDatabaseService, "querySql" | "executeSql">;

interface GoalRow {
  scope: string;
  target_date: string | null;
  study_days: string;
  minutes: number | null;
  cards: number | null;
  modified: string;
  level: string | null;
  fill: string | null;
}

function daysText(days: readonly number[]): string {
  return EVERY_WEEKDAY.filter((day) => days.includes(day)).join("");
}

function positive(value: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function levelOf(value: string | null): GoalLevel | null {
  return GOAL_LEVELS.find((level) => level === value) ?? null;
}

/** The stored parts of a fill, with short names; what matches the default is left out. */
function fillParts(fill: GoalFill): Record<string, string | number | null> {
  const { newCards, dueCards, lateDays, order, together, newOrder } = fill;
  const kept: Record<string, string | number | null> = {};
  if (positive(newCards) !== null) kept.new = positive(newCards);
  if (positive(dueCards) !== null) kept.due = positive(dueCards);
  if (lateDays !== DEFAULT_GOAL_FILL.lateDays) kept.late = lateDays;
  if (order.join() !== DEFAULT_GOAL_FILL.order.join()) kept.order = order.join();
  if (!together) kept.decks = "apart";
  if (newOrder !== null) kept.from = newOrder;
  return kept;
}

export function fillText(fill: GoalFill): string {
  return JSON.stringify(fillParts(fill));
}

/** A goal's fill as it is stored, together with its share in percent. */
function storedFill({ fill, levelShare }: Pick<GoalTerms, "fill" | "levelShare">): string {
  const kept = fillParts(fill);
  if (levelShare !== DEFAULT_LEVEL_SHARE) kept.share = Math.round(levelShare * 100);
  return JSON.stringify(kept);
}

function storedValues(text: string | null | undefined): Map<string, unknown> {
  let kept: unknown = null;
  try {
    kept = JSON.parse(text || "{}");
  } catch {
    // Unreadable text means the defaults.
  }
  return new Map<string, unknown>(typeof kept === "object" && kept !== null ? Object.entries(kept) : []);
}

/** The share stored with a fill; the default when it is missing or unknown. */
export function parseLevelShare(text: string | null | undefined): number {
  const percent = storedValues(text).get("share");
  return LEVEL_SHARES.find((share) => Math.round(share * 100) === percent) ?? DEFAULT_LEVEL_SHARE;
}

/** A stored fill; whatever is missing or unknown is the default. */
export function parseFill(text: string | null | undefined): GoalFill {
  const values = storedValues(text);
  const count = (name: string): number | null => {
    const value = values.get(name);
    return typeof value === "number" ? positive(value) : null;
  };
  const late = values.has("late") ? LATE_DAYS.find((days) => days === values.get("late")) : undefined;
  return {
    newCards: count("new"),
    dueCards: count("due"),
    lateDays: late === undefined ? DEFAULT_GOAL_FILL.lateDays : late,
    order: DAY_ORDERS.find((order) => order.join() === values.get("order")) ?? DEFAULT_GOAL_FILL.order,
    together: values.get("decks") !== "apart",
    newOrder: NEW_CARD_ORDERS.find((order) => order === values.get("from")) ?? null,
  };
}

/** The stored row as a goal; null once it was removed, or when its date is unreadable. */
function goalOfRow(row: GoalRow): StudyGoal | null {
  if (row.target_date === null || !/^\d{4}-\d{2}-\d{2}$/.test(row.target_date)) return null;
  const studyDays = EVERY_WEEKDAY.filter((day) => String(row.study_days).includes(String(day)));
  return {
    scope: row.scope,
    targetDate: row.target_date,
    studyDays: studyDays.length > 0 ? studyDays : EVERY_WEEKDAY,
    minutes: positive(row.minutes),
    cards: positive(row.cards),
    level: levelOf(row.level),
    levelShare: parseLevelShare(row.fill),
    fill: parseFill(row.fill),
    modified: row.modified,
  };
}

/** Every goal that is set, the nearest date first. */
export async function loadStudyGoals(db: Pick<IDatabaseService, "querySql">): Promise<StudyGoal[]> {
  const rows = await db.querySql<GoalRow>(
    `SELECT ${STUDY_GOAL_COLUMNS} FROM study_goals WHERE target_date IS NOT NULL ORDER BY target_date, scope`,
    [],
    { asObject: true }
  );
  return rows.map(goalOfRow).filter((goal): goal is StudyGoal => goal !== null);
}

/** Stores a scope's goal, or its removal when `terms` is null, and returns the op other devices need. */
export async function writeStudyGoal(db: GoalStore, scope: string, terms: GoalTerms | null, now: string): Promise<StudyGoalOp> {
  const rows = await db.querySql<{ modified: string }>("SELECT modified FROM study_goals WHERE scope = ?", [scope], { asObject: true });
  // Two changes can land in the same millisecond, and the later one must still win.
  const last = rows[0]?.modified;
  const at = last && last >= now ? new Date(Date.parse(last) + 1).toISOString() : now;
  const op: StudyGoalOp = {
    o: "study_goal",
    p: {
      scope,
      targetDate: terms?.targetDate ?? null,
      studyDays: terms ? daysText(terms.studyDays) : "",
      minutes: terms ? positive(terms.minutes) : null,
      cards: terms ? positive(terms.cards) : null,
      at,
      level: terms?.level ?? null,
      fill: terms ? storedFill(terms) : null,
    },
  };
  await applyStudyGoal(db, op);
  return op;
}

export async function applyStudyGoal(db: Pick<IDatabaseService, "executeSql">, op: StudyGoalOp): Promise<void> {
  const { scope, targetDate, studyDays, minutes, cards, at, level, fill } = op.p;
  await db.executeSql(UPSERT_STUDY_GOAL_SQL, [scope, targetDate, studyDays, minutes, cards, at, level ?? null, fill ?? null]);
}

/** The scope a goal takes when `from` becomes `to`; a folder takes the folders inside it along. */
function movedScope(scope: string, from: string, to: string): string | null {
  if (scope === from) return to;
  return from.startsWith("folder:") && scope.startsWith(`${from}/`) ? to + scope.slice(from.length) : null;
}

/** Carries a goal along when what it covers takes a new id, such as a renamed note's deck or a renamed folder. */
export async function moveStudyGoal(db: GoalStore, from: string, to: string, now: string): Promise<StudyGoalOp[]> {
  if (from === to) return [];
  const ops: StudyGoalOp[] = [];
  for (const goal of await loadStudyGoals(db)) {
    const scope = movedScope(goal.scope, from, to);
    if (scope === null) continue;
    ops.push(await writeStudyGoal(db, scope, goal, now), await writeStudyGoal(db, goal.scope, null, now));
  }
  return ops;
}

/** A copy's goals, whichever columns it has; none when it predates goals. */
export function readStudyGoals(remote: RawDatabase): SqlJsValue[][] {
  for (const columns of [STUDY_GOAL_COLUMNS, STUDY_GOAL_OLD_COLUMNS]) {
    try {
      const rows: SqlJsValue[][] = [];
      const read = remote.prepare(`SELECT ${columns} FROM study_goals`);
      try {
        while (read.step()) rows.push(read.get());
      } finally {
        read.free();
      }
      return rows;
    } catch {
      // The copy is older than these columns.
    }
  }
  return [];
}

/** Folds another database's goals into this one, newer winning. */
export function mergeStudyGoals(db: RawDatabase, remote: RawDatabase): void {
  for (const row of readStudyGoals(remote)) db.run(UPSERT_STUDY_GOAL_SQL, row);
}
