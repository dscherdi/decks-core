import type { RawDatabase } from "../services/FlashcardSynchronizer";
import { MATURE_STABILITY_DAYS } from "./types";

/** Bumped whenever a total or the rule behind it changes, so every database rebuilds its totals. */
export const REVIEW_TOTALS_VERSION = 1;
/** A review counts toward true retention once it comes a day or more after the last. */
export const RETENTION_MIN_INTERVAL_MINUTES = 1440;

const TABLE = "review_totals";
const TRIGGER_PREFIX = "review_totals_";
const SAVEPOINT = "review_totals_rebuild";

export const REVIEW_TOTAL_COLUMNS = [
  "reviews",
  "time_ms",
  "young_total",
  "young_passed",
  "mature_total",
  "mature_passed",
] as const;
export type ReviewTotalColumn = (typeof REVIEW_TOTAL_COLUMNS)[number];

/** What one review log adds to each total, for the row named `row` (an alias, NEW or OLD). */
export function reviewContributions(row: string): Record<ReviewTotalColumn, string> {
  const day = RETENTION_MIN_INTERVAL_MINUTES;
  // Retention counts reviews a day or more after the last, and a new card's first that sent it a day out.
  const counted = `(${row}.old_interval_minutes > ${day} OR (${row}.old_state = 'new' AND ${row}.new_state = 'review' AND ${row}.new_interval_minutes > ${day}))`;
  const passed = `${counted} AND ${row}.rating >= 3`;
  const young = `${row}.old_stability < ${MATURE_STABILITY_DAYS}`;
  return {
    reviews: "1",
    time_ms: `COALESCE(${row}.time_elapsed_ms, 0)`,
    young_total: `CASE WHEN ${counted} THEN (CASE WHEN ${young} THEN 1 ELSE 0 END) ELSE 0 END`,
    young_passed: `CASE WHEN ${passed} THEN (CASE WHEN ${young} THEN 1 ELSE 0 END) ELSE 0 END`,
    mature_total: `CASE WHEN ${counted} THEN (CASE WHEN ${young} THEN 0 ELSE 1 END) ELSE 0 END`,
    mature_passed: `CASE WHEN ${passed} THEN (CASE WHEN ${young} THEN 0 ELSE 1 END) ELSE 0 END`,
  };
}

/** Each total summed over the review logs aliased `row`, one result column per total. */
export function reviewTotalsSelect(row: string): string {
  const parts = reviewContributions(row);
  return REVIEW_TOTAL_COLUMNS.map((column) => `COALESCE(SUM(${parts[column]}), 0) AS ${column}`).join(",\n  ");
}

/** Every review log column a total reads, taken from the rules themselves; the update trigger watches these. */
export const REVIEW_TOTALS_READ_COLUMNS: readonly string[] = (() => {
  const columns = new Set(["flashcard_id"]);
  const pattern = /\bentry\.(\w+)/g;
  const text = Object.values(reviewContributions("entry")).join(" ");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) columns.add(match[1]);
  return [...columns];
})();

type TriggerKind = "insert" | "update" | "delete";
const KINDS: TriggerKind[] = ["insert", "update", "delete"];
const BUILD_TABLE = "review_totals_build";
const triggerName = (kind: TriggerKind, building = false) =>
  `${TRIGGER_PREFIX}${building ? "build_" : ""}${kind}_v${REVIEW_TOTALS_VERSION}`;
export const REVIEW_TOTALS_TRIGGERS = KINDS.map((kind) => triggerName(kind));
/** While a build is under way, only rows it has already counted are kept up by triggers. */
export const REVIEW_TOTALS_BUILD_TRIGGERS = KINDS.map((kind) => triggerName(kind, true));

/** The totals tables and their triggers as they stand; feed the rows to reviewTotalsState. */
export const REVIEW_TOTALS_STATE_SQL = `
  SELECT type, name FROM sqlite_master
  WHERE (type = 'table' AND name IN ('${TABLE}', '${BUILD_TABLE}'))
     OR (type = 'trigger' AND tbl_name = 'review_logs' AND substr(name, 1, ${TRIGGER_PREFIX.length}) = '${TRIGGER_PREFIX}')`;

export interface SchemaEntry {
  type: string;
  name: string;
}

/** current: kept by this version; building: this version's build under way; newer: a later version's, left alone. */
export type ReviewTotalsState = "current" | "building" | "newer" | "rebuild";

function triggerVersion(name: string): number {
  const match = /_v(\d+)$/.exec(name);
  return match ? Number(match[1]) : 0;
}

export function reviewTotalsState(entries: readonly SchemaEntry[]): ReviewTotalsState {
  const triggers = entries.filter((entry) => entry.type === "trigger").map((entry) => entry.name);
  if (triggers.some((name) => triggerVersion(name) > REVIEW_TOTALS_VERSION)) return "newer";
  const has = (name: string) => entries.some((entry) => entry.type === "table" && entry.name === name);
  const exactly = (names: string[]) => triggers.length === names.length && names.every((name) => triggers.includes(name));
  if (!has(TABLE)) return "rebuild";
  if (!has(BUILD_TABLE) && exactly(REVIEW_TOTALS_TRIGGERS)) return "current";
  if (has(BUILD_TABLE) && exactly(REVIEW_TOTALS_BUILD_TRIGGERS)) return "building";
  return "rebuild";
}

/** Adds (or with "-" takes away) the review `row` from its card's totals; a card's row exists while it has reviews. */
function applyRow(row: "NEW" | "OLD", sign: "+" | "-"): string[] {
  const parts = reviewContributions(row);
  const set = REVIEW_TOTAL_COLUMNS.map((column) => `${column} = ${column} ${sign} (${parts[column]})`).join(", ");
  const update = `UPDATE ${TABLE} SET ${set} WHERE flashcard_id = ${row}.flashcard_id;`;
  if (sign === "-") return [update, `DELETE FROM ${TABLE} WHERE flashcard_id = ${row}.flashcard_id AND reviews <= 0;`];
  // No conflict clause: the statement that fired the trigger would impose its own.
  const create = `INSERT INTO ${TABLE} (flashcard_id) SELECT ${row}.flashcard_id
    WHERE ${row}.flashcard_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${TABLE} WHERE flashcard_id = ${row}.flashcard_id);`;
  return [create, update];
}

function triggers(building: boolean): string[] {
  // A row the build hasn't reached yet is counted when it gets there, as it is then.
  const counted = (row: "NEW" | "OLD") => (building ? ` WHEN ${row}.rowid <= (SELECT cursor FROM ${BUILD_TABLE})` : "");
  const trigger = (kind: TriggerKind, event: string, row: "NEW" | "OLD", body: string[]) =>
    `CREATE TRIGGER ${triggerName(kind, building)} AFTER ${event} ON review_logs${counted(row)}\nBEGIN\n  ${body.join("\n  ")}\nEND`;
  return [
    trigger("insert", "INSERT", "NEW", applyRow("NEW", "+")),
    trigger("update", `UPDATE OF ${REVIEW_TOTALS_READ_COLUMNS.join(", ")}`, "OLD", [...applyRow("OLD", "-"), ...applyRow("NEW", "+")]),
    trigger("delete", "DELETE", "OLD", applyRow("OLD", "-")),
  ];
}

export const REVIEW_TOTALS_TRIGGER_SQL = triggers(false);
export const REVIEW_TOTALS_BUILD_TRIGGER_SQL = triggers(true);

const CREATE_TABLE_SQL = `CREATE TABLE ${TABLE} (
  flashcard_id TEXT PRIMARY KEY NOT NULL,
  ${REVIEW_TOTAL_COLUMNS.map((column) => `${column} INTEGER NOT NULL DEFAULT 0`).join(",\n  ")}
) WITHOUT ROWID`;

/** Every card's totals as the review logs give them, in the table's row shape. */
export const REVIEW_TOTALS_FROM_LOGS_SQL = `
  SELECT rl.flashcard_id,
  ${reviewTotalsSelect("rl")}
  FROM review_logs rl NOT INDEXED
  WHERE rl.flashcard_id IS NOT NULL
  GROUP BY rl.flashcard_id`;

/** Adds the totals of the logs with rowids in (cursor, `upTo`] to the cards' rows. */
function addLogsSQL(upTo: string): string {
  const add = REVIEW_TOTAL_COLUMNS.map((column) => `${column} = ${column} + excluded.${column}`).join(", ");
  return `INSERT INTO ${TABLE} (flashcard_id, ${REVIEW_TOTAL_COLUMNS.join(", ")})
  SELECT rl.flashcard_id, ${reviewTotalsSelect("rl")}
  FROM review_logs rl
  WHERE rl.rowid > (SELECT cursor FROM ${BUILD_TABLE}) AND rl.rowid <= ${upTo} AND rl.flashcard_id IS NOT NULL
  GROUP BY rl.flashcard_id
  ON CONFLICT(flashcard_id) DO UPDATE SET ${add};`;
}

const inSavepoint = (statements: string[]) => [`SAVEPOINT ${SAVEPOINT};`, ...statements, `RELEASE ${SAVEPOINT};`].join("\n");

/** Starts a build from nothing, dropping whatever totals there were; `entries` are what REVIEW_TOTALS_STATE_SQL found. */
export function reviewTotalsStartSQL(entries: readonly SchemaEntry[]): string {
  const old = entries.filter((entry) => entry.type === "trigger").map((entry) => `DROP TRIGGER IF EXISTS "${entry.name.replace(/"/g, '""')}";`);
  return inSavepoint([
    ...old,
    `DROP TABLE IF EXISTS ${TABLE};`,
    `DROP TABLE IF EXISTS ${BUILD_TABLE};`,
    `${CREATE_TABLE_SQL};`,
    `CREATE TABLE ${BUILD_TABLE} (cursor INTEGER NOT NULL, up_to INTEGER);`,
    `INSERT INTO ${BUILD_TABLE} (cursor) VALUES (0);`,
    ...REVIEW_TOTALS_BUILD_TRIGGER_SQL.map((sql) => `${sql};`),
  ]);
}

/** Counts the next `rows` logs in storage order and moves the build past them. */
export function reviewTotalsSliceSQL(rows: number): string {
  const next = `(SELECT MAX(rowid) FROM (SELECT rowid FROM review_logs WHERE rowid > (SELECT cursor FROM ${BUILD_TABLE}) ORDER BY rowid LIMIT ${Math.max(1, Math.floor(rows))}))`;
  return inSavepoint([
    `UPDATE ${BUILD_TABLE} SET up_to = ${next};`,
    addLogsSQL(`(SELECT up_to FROM ${BUILD_TABLE})`),
    `UPDATE ${BUILD_TABLE} SET cursor = COALESCE(up_to, cursor), up_to = NULL;`,
  ]);
}

/** Whether logs remain that the build hasn't counted; one row, `more`. */
export const REVIEW_TOTALS_MORE_SQL = `SELECT EXISTS (SELECT 1 FROM review_logs WHERE rowid > (SELECT cursor FROM ${BUILD_TABLE})) AS more`;

/** Counts every log left and switches to the plain triggers, in one step, so nothing written meanwhile is missed. */
export const REVIEW_TOTALS_FINISH_SQL = inSavepoint([
  addLogsSQL("(SELECT MAX(rowid) FROM review_logs)"),
  ...REVIEW_TOTALS_BUILD_TRIGGERS.map((name) => `DROP TRIGGER ${name};`),
  ...REVIEW_TOTALS_TRIGGER_SQL.map((sql) => `${sql};`),
  `DROP TABLE ${BUILD_TABLE};`,
]);

export const REVIEW_TOTALS_ROLLBACK_SQL = `ROLLBACK TO ${SAVEPOINT}; RELEASE ${SAVEPOINT};`;

/** The kept totals of every card, or of the cards of `deckCount` decks whose ids follow as parameters. */
export function reviewTotalsReadSQL(deckCount: number): string {
  const sums = REVIEW_TOTAL_COLUMNS.map((column) => `COALESCE(SUM(t.${column}), 0) AS ${column}`).join(", ");
  if (deckCount === 0) return `SELECT ${sums} FROM ${TABLE} t`;
  const placeholders = Array.from({ length: deckCount }, () => "?").join(",");
  return `SELECT ${sums} FROM ${TABLE} t JOIN flashcards f ON f.id = t.flashcard_id WHERE f.deck_id IN (${placeholders})`;
}

export interface ReviewTotalsBuild {
  /** Logs counted per step, each its own write; without it the whole build is one step. */
  sliceRows?: number;
  /** Asked before each step; false leaves the build where it is, to go on another time. */
  wanted?: () => boolean;
}

/** Builds or finishes the totals when they are missing, older or half built; never touches a later version's. */
export async function buildReviewTotalsWith(
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  execute: (sql: string) => Promise<void>,
  build: ReviewTotalsBuild = {}
): Promise<ReviewTotalsState> {
  const run = async (sql: string) => {
    try {
      await execute(sql);
    } catch (error) {
      await execute(REVIEW_TOTALS_ROLLBACK_SQL).catch(() => undefined);
      throw error;
    }
  };
  const entries = (await query(REVIEW_TOTALS_STATE_SQL)).map((row) => ({ type: String(row.type), name: String(row.name) }));
  const state = reviewTotalsState(entries);
  if (state === "current" || state === "newer") return state;
  if (state === "rebuild") await run(reviewTotalsStartSQL(entries));
  while (build.sliceRows !== undefined) {
    const [row] = await query(REVIEW_TOTALS_MORE_SQL);
    if (!row?.more) break;
    if (build.wanted && !build.wanted()) return "building";
    await run(reviewTotalsSliceSQL(build.sliceRows));
  }
  await run(REVIEW_TOTALS_FINISH_SQL);
  return "current";
}

/** The whole build in one go, for a database driven synchronously, as the plugin's is. */
export function ensureReviewTotals(db: RawDatabase): ReviewTotalsState {
  const stmt = db.prepare(REVIEW_TOTALS_STATE_SQL);
  const entries: SchemaEntry[] = [];
  try {
    while (stmt.step()) {
      const [type, name] = stmt.get();
      entries.push({ type: String(type), name: String(name) });
    }
  } finally {
    stmt.free();
  }
  const state = reviewTotalsState(entries);
  if (state === "current" || state === "newer") return state;
  const run = (sql: string) => {
    try {
      db.run(sql);
    } catch (error) {
      try {
        db.run(REVIEW_TOTALS_ROLLBACK_SQL);
      } catch {
        // The savepoint never opened.
      }
      throw error;
    }
  };
  if (state === "rebuild") run(reviewTotalsStartSQL(entries));
  run(REVIEW_TOTALS_FINISH_SQL);
  return "current";
}
