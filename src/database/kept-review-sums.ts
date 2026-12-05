import type { RawDatabase } from "../services/FlashcardSynchronizer";
import type { KeptSumsBuild, KeptSumsState, SchemaEntry } from "./kept-sums";
import { REVIEW_QUARTER_HOURS_STATE_SQL, buildReviewQuarterHoursWith, ensureReviewQuarterHours, reviewQuarterHoursState } from "./review-quarter-hours";
import { REVIEW_TOTALS_STATE_SQL, buildReviewTotalsWith, ensureReviewTotals, reviewTotalsState } from "./review-totals";

type Query = (sql: string) => Promise<Record<string, unknown>[]>;
type Execute = (sql: string) => Promise<void>;

/** Every table of sums kept over the review logs, in the order they are built. */
const KEPT = [
  { stateSQL: REVIEW_TOTALS_STATE_SQL, state: reviewTotalsState, buildWith: buildReviewTotalsWith, ensure: ensureReviewTotals },
  {
    stateSQL: REVIEW_QUARTER_HOURS_STATE_SQL,
    state: reviewQuarterHoursState,
    buildWith: buildReviewQuarterHoursWith,
    ensure: ensureReviewQuarterHours,
  },
];

/** Whether every kept table is current, or a later version's that this one leaves alone. */
export async function keptReviewSumsSettled(query: Query): Promise<boolean> {
  for (const kept of KEPT) {
    const entries: SchemaEntry[] = (await query(kept.stateSQL)).map((row) => ({ type: String(row.type), name: String(row.name) }));
    const state = kept.state(entries);
    if (state !== "current" && state !== "newer") return false;
  }
  return true;
}

/** Builds whichever kept tables need it, one after another; "building" once one is left unfinished. */
export async function buildKeptReviewSumsWith(query: Query, execute: Execute, build: KeptSumsBuild = {}): Promise<KeptSumsState> {
  for (const kept of KEPT) {
    if ((await kept.buildWith(query, execute, build)) === "building") return "building";
  }
  return "current";
}

/** Every kept table built in one go, for a database driven synchronously, as the plugin's is. */
export function ensureKeptReviewSums(db: RawDatabase): void {
  for (const kept of KEPT) kept.ensure(db);
}
