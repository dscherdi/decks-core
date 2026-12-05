import { keptSums, type KeptSumsBuild, type KeptSumsState, type SchemaEntry } from "./kept-sums";
import { MATURE_STABILITY_DAYS } from "./types";

/** Bumped whenever a total or the rule behind it changes, so every database rebuilds its totals. */
export const REVIEW_TOTALS_VERSION = 1;
/** A review counts toward true retention once it comes a day or more after the last. */
export const RETENTION_MIN_INTERVAL_MINUTES = 1440;

const TABLE = "review_totals";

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

const TOTALS = keptSums({
  table: TABLE,
  version: REVIEW_TOTALS_VERSION,
  keyColumn: "flashcard_id",
  key: (row) => `${row}.flashcard_id`,
  columns: REVIEW_TOTAL_COLUMNS,
  contributions: reviewContributions,
});

/** Each total summed over the review logs aliased `row`, one result column per total. */
export const reviewTotalsSelect = (row: string): string => TOTALS.select(row);

/** Every review log column a total reads, taken from the rules themselves; the update trigger watches these. */
export const REVIEW_TOTALS_READ_COLUMNS: readonly string[] = TOTALS.readColumns;
export const REVIEW_TOTALS_TRIGGERS = TOTALS.triggerNames;
/** While a build is under way, only rows it has already counted are kept up by triggers. */
export const REVIEW_TOTALS_BUILD_TRIGGERS = TOTALS.buildTriggerNames;

/** The totals tables and their triggers as they stand; feed the rows to reviewTotalsState. */
export const REVIEW_TOTALS_STATE_SQL = TOTALS.stateSQL;

export type { SchemaEntry };

/** current: kept by this version; building: this version's build under way; newer: a later version's, left alone. */
export type ReviewTotalsState = KeptSumsState;

export const reviewTotalsState = TOTALS.state;
export const REVIEW_TOTALS_TRIGGER_SQL = TOTALS.triggerSQL;
export const REVIEW_TOTALS_BUILD_TRIGGER_SQL = TOTALS.buildTriggerSQL;

/** Every card's totals as the review logs give them, in the table's row shape. */
export const REVIEW_TOTALS_FROM_LOGS_SQL = TOTALS.fromLogsSQL;

/** Starts a build from nothing, dropping whatever totals there were; `entries` are what REVIEW_TOTALS_STATE_SQL found. */
export const reviewTotalsStartSQL = TOTALS.startSQL;
/** Counts the next `rows` logs in storage order and moves the build past them. */
export const reviewTotalsSliceSQL = TOTALS.sliceSQL;
/** Whether logs remain that the build hasn't counted; one row, `more`. */
export const REVIEW_TOTALS_MORE_SQL = TOTALS.moreSQL;
/** Counts every log left and switches to the plain triggers, in one step, so nothing written meanwhile is missed. */
export const REVIEW_TOTALS_FINISH_SQL = TOTALS.finishSQL;
export const REVIEW_TOTALS_ROLLBACK_SQL = TOTALS.rollbackSQL;

/** The kept totals of every card, or of the cards of `deckCount` decks whose ids follow as parameters. */
export function reviewTotalsReadSQL(deckCount: number): string {
  const sums = REVIEW_TOTAL_COLUMNS.map((column) => `COALESCE(SUM(t.${column}), 0) AS ${column}`).join(", ");
  if (deckCount === 0) return `SELECT ${sums} FROM ${TABLE} t`;
  const placeholders = Array.from({ length: deckCount }, () => "?").join(",");
  return `SELECT ${sums} FROM ${TABLE} t JOIN flashcards f ON f.id = t.flashcard_id WHERE f.deck_id IN (${placeholders})`;
}

export type ReviewTotalsBuild = KeptSumsBuild;

/** Builds or finishes the totals when they are missing, older or half built; never touches a later version's. */
export const buildReviewTotalsWith = TOTALS.buildWith;

/** The whole build in one go, for a database driven synchronously, as the plugin's is. */
export const ensureReviewTotals = TOTALS.ensure;
