import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { SqlJsValue } from "../database/sql-types";
import type { RawDatabase } from "./FlashcardSynchronizer";
import type { StudyGoalOp } from "./SyncLog.types";

/** What the learner chose: by when, on which weekdays, for how long a day and how many of the cards. */
export interface GoalTerms {
  /** The local date the cards should be known on, as `YYYY-MM-DD`. */
  targetDate: string;
  /** Weekdays studied on, as `Date.getDay()` numbers in ascending order. */
  studyDays: readonly number[];
  /** Minutes a study day on average; null for no limit. */
  minutes: number | null;
  /** Only this many of the cards, those already seen included; null for all of them. */
  cards: number | null;
}

/** A goal for the decks of a statistics scope: `deck:`, `folder:`, `tag:` or `pkg:`. */
export interface StudyGoal extends GoalTerms {
  scope: string;
  modified: string;
}

export const EVERY_WEEKDAY: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

/** Newer wins, so a goal arriving late never brings back a removed one. */
export const UPSERT_STUDY_GOAL_SQL = `
  INSERT INTO study_goals (scope, target_date, study_days, minutes, cards, modified) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(scope) DO UPDATE SET target_date = excluded.target_date, study_days = excluded.study_days,
    minutes = excluded.minutes, cards = excluded.cards, modified = excluded.modified
  WHERE excluded.modified > study_goals.modified`;

type GoalStore = Pick<IDatabaseService, "querySql" | "executeSql">;

interface GoalRow {
  scope: string;
  target_date: string | null;
  study_days: string;
  minutes: number | null;
  cards: number | null;
  modified: string;
}

function daysText(days: readonly number[]): string {
  return EVERY_WEEKDAY.filter((day) => days.includes(day)).join("");
}

function positive(value: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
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
    modified: row.modified,
  };
}

/** Every goal that is set, the nearest date first. */
export async function loadStudyGoals(db: Pick<IDatabaseService, "querySql">): Promise<StudyGoal[]> {
  const rows = await db.querySql<GoalRow>(
    "SELECT scope, target_date, study_days, minutes, cards, modified FROM study_goals WHERE target_date IS NOT NULL ORDER BY target_date, scope",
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
    },
  };
  await applyStudyGoal(db, op);
  return op;
}

export async function applyStudyGoal(db: Pick<IDatabaseService, "executeSql">, op: StudyGoalOp): Promise<void> {
  const { scope, targetDate, studyDays, minutes, cards, at } = op.p;
  await db.executeSql(UPSERT_STUDY_GOAL_SQL, [scope, targetDate, studyDays, minutes, cards, at]);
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

/** Folds another database's goals into this one, newer winning. */
export function mergeStudyGoals(db: RawDatabase, remote: RawDatabase): void {
  const rows: SqlJsValue[][] = [];
  try {
    const read = remote.prepare("SELECT scope, target_date, study_days, minutes, cards, modified FROM study_goals");
    try {
      while (read.step()) rows.push(read.get());
    } finally {
      read.free();
    }
  } catch {
    // The other copy predates goals.
    return;
  }
  for (const row of rows) db.run(UPSERT_STUDY_GOAL_SQL, row);
}
