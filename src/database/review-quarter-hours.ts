import { keptSums, type KeptSumsBuild, type KeptSumsState } from "./kept-sums";
import { HELD_LEVELS, MATURITY_LEVEL_DAYS, type HeldLevel } from "./types";

/** Bumped whenever a sum, the key or the rule behind them changes, so every database rebuilds the table. */
export const REVIEW_QUARTER_HOURS_VERSION = 1;
export const QUARTER_HOUR_MS = 15 * 60 * 1000;

const TABLE = "review_quarter_hours";
/** The one shape every writer stores (toISOString); other timestamps share the key ''. */
const ISO_GLOB = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z";

/** Whether a card's state and stability put it at `level`, as maturityLevelOf reads them. */
export function levelBandSql(state: string, stability: string, level: HeldLevel): string {
  const d = MATURITY_LEVEL_DAYS;
  const bounds: Record<HeldLevel, [number | null, number | null]> = {
    learning: [null, d.young],
    young: [d.young, d.mature],
    mature: [d.mature, d.strong],
    strong: [d.strong, d.mastered],
    mastered: [d.mastered, null],
  };
  const [low, high] = bounds[level];
  const parts = [`${state} <> 'new'`];
  if (low !== null) parts.push(`${stability} >= ${low}`);
  if (high !== null) parts.push(`${stability} < ${high}`);
  return parts.join(" AND ");
}

/** The UTC quarter hour of `row`'s reviewed_at as `YYYY-MM-DDTHH:MM`; '' when it isn't in toISOString's shape. */
export function quarterHourKeySQL(row: string): string {
  const at = `${row}.reviewed_at`;
  const minute = `substr(${at}, 15, 2)`;
  const quarter = `CASE WHEN ${minute} < '15' THEN '00' WHEN ${minute} < '30' THEN '15' WHEN ${minute} < '45' THEN '30' ELSE '45' END`;
  return `(CASE WHEN ${at} GLOB '${ISO_GLOB}' THEN substr(${at}, 1, 14) || ${quarter} ELSE '' END)`;
}

/** The key of the quarter hour starting at `ms`, a multiple of QUARTER_HOUR_MS. */
export function quarterHourKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16);
}

export const heldLevelColumn = (level: HeldLevel) => `held_${level}`;

export const REVIEW_QUARTER_HOUR_COLUMNS = [
  "reviews",
  "time_ms",
  "paced",
  "paced_ms",
  "new_cards",
  "learning_cards",
  "review_cards",
  "rating_1",
  "rating_2",
  "rating_3",
  "rating_4",
  "label_again",
  "label_hard",
  "label_good",
  "label_easy",
  ...HELD_LEVELS.map(heldLevelColumn),
] as const;

/** What one review log adds to each column, for the row named `row` (an alias, NEW or OLD). */
export function quarterHourContributions(row: string): Record<string, string> {
  const flag = (condition: string) => `CASE WHEN ${condition} THEN 1 ELSE 0 END`;
  const time = `${row}.time_elapsed_ms`;
  const repetitions = `${row}.old_repetitions`;
  const parts: Record<string, string> = {
    reviews: "1",
    time_ms: `COALESCE(${time}, 0)`,
    paced: flag(`${time} > 0`),
    paced_ms: `CASE WHEN ${time} > 0 THEN ${time} ELSE 0 END`,
    new_cards: flag(`${repetitions} = 0`),
    learning_cards: flag(`${repetitions} > 0 AND ${repetitions} < 3`),
    review_cards: flag(`${repetitions} >= 3`),
  };
  for (const rating of [1, 2, 3, 4]) parts[`rating_${rating}`] = flag(`${row}.rating = ${rating}`);
  for (const label of ["again", "hard", "good", "easy"]) parts[`label_${label}`] = flag(`${row}.rating_label = '${label}'`);
  // A card moving into a level adds one to it; moving out takes one away.
  for (const level of HELD_LEVELS) {
    const into = flag(levelBandSql(`${row}.new_state`, `${row}.new_stability`, level));
    const out = flag(levelBandSql(`${row}.old_state`, `${row}.old_stability`, level));
    parts[heldLevelColumn(level)] = `(${into}) - (${out})`;
  }
  return parts;
}

const QUARTER_HOURS = keptSums({
  table: TABLE,
  version: REVIEW_QUARTER_HOURS_VERSION,
  keyColumn: "quarter_hour",
  key: quarterHourKeySQL,
  columns: REVIEW_QUARTER_HOUR_COLUMNS,
  contributions: quarterHourContributions,
});

export const REVIEW_QUARTER_HOURS_READ_COLUMNS: readonly string[] = QUARTER_HOURS.readColumns;
export const REVIEW_QUARTER_HOURS_TRIGGERS = QUARTER_HOURS.triggerNames;
export const REVIEW_QUARTER_HOURS_BUILD_TRIGGERS = QUARTER_HOURS.buildTriggerNames;
export const REVIEW_QUARTER_HOURS_STATE_SQL = QUARTER_HOURS.stateSQL;
export const reviewQuarterHoursState = QUARTER_HOURS.state;
export const REVIEW_QUARTER_HOURS_TRIGGER_SQL = QUARTER_HOURS.triggerSQL;
export const REVIEW_QUARTER_HOURS_BUILD_TRIGGER_SQL = QUARTER_HOURS.buildTriggerSQL;
/** Every quarter hour's sums as the review logs give them, in the table's row shape. */
export const REVIEW_QUARTER_HOURS_FROM_LOGS_SQL = QUARTER_HOURS.fromLogsSQL;
export const reviewQuarterHoursStartSQL = QUARTER_HOURS.startSQL;
export const REVIEW_QUARTER_HOURS_MORE_SQL = QUARTER_HOURS.moreSQL;
export const reviewQuarterHoursSelect = (row: string): string => QUARTER_HOURS.select(row);

export type ReviewQuarterHoursState = KeptSumsState;

/** Builds or finishes the quarter hours when they are missing, older or half built; never touches a later version's. */
export const buildReviewQuarterHoursWith: (
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  execute: (sql: string) => Promise<void>,
  build?: KeptSumsBuild
) => Promise<KeptSumsState> = QUARTER_HOURS.buildWith;

/** The whole build in one go, for a database driven synchronously, as the plugin's is. */
export const ensureReviewQuarterHours = QUARTER_HOURS.ensure;

/** How many reviews have a timestamp the quarter hours can't place; one row, `n`. */
export const REVIEW_QUARTER_HOURS_UNPLACED_SQL = `SELECT COALESCE((SELECT reviews FROM ${TABLE} WHERE quarter_hour = ''), 0) AS n`;

/** Each column summed over the quarter hours from `lo` up to `hi` (keys), for every `(i, lo, hi)` in `ranges`. */
export function quarterHourRangesSQL(ranges: string, columns: readonly string[]): string {
  return `WITH range(i, lo, hi) AS (VALUES ${ranges})
  SELECT range.i AS i, (
    SELECT json_array(${columns.map((column) => `SUM(q.${column})`).join(", ")})
    FROM ${TABLE} q WHERE q.quarter_hour >= range.lo AND q.quarter_hour < range.hi
  ) AS sums
  FROM range`;
}
