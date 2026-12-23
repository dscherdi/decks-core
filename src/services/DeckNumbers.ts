/** Deck list numbers (maturity levels, mastery, two-week forecast, recent decks), each one grouped query for every deck. */
import {
  cardMastery,
  MATURITY_LEVEL_DAYS,
  MATURITY_LEVELS,
  masterySql,
  maturityLevelOf,
  type Flashcard,
  type MaturityLevel,
} from "../database/types";
import { NOT_ARCHIVED } from "../database/schemas";
import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { TreeNode } from "../utils/deck-tree";
import { studyDayStart } from "../utils/date-utils";

export type LevelCounts = Record<MaturityLevel, number>;

/** Cards per level, and each level's sum of card mastery (0 to 1 a card). */
export interface DeckLevels {
  count: LevelCounts;
  mastery: LevelCounts;
}

/** Days a deck's forecast covers, today first. */
export const FORECAST_DAYS = 14;

function emptyCounts(): LevelCounts {
  return { new: 0, learning: 0, young: 0, mature: 0, strong: 0, mastered: 0 };
}

export function emptyLevels(): DeckLevels {
  return { count: emptyCounts(), mastery: emptyCounts() };
}

export function addLevels(into: DeckLevels, from: DeckLevels | undefined): DeckLevels {
  if (from)
    for (const level of MATURITY_LEVELS) {
      into.count[level] += from.count[level];
      into.mastery[level] += from.mastery[level];
    }
  return into;
}

export function addForecast(into: number[], from: readonly number[] | undefined): number[] {
  if (from) from.forEach((count, day) => (into[day] = (into[day] ?? 0) + count));
  return into;
}

export function levelTotal(levels: DeckLevels): number {
  return MATURITY_LEVELS.reduce((sum, level) => sum + levels.count[level], 0);
}

/** Cards at Mature or above. */
export function matureOrBetter(levels: DeckLevels): number {
  return levels.count.mature + levels.count.strong + levels.count.mastered;
}

/** A level's share of the deck's mastery score, from 0 to 1. */
export function masteryShare(levels: DeckLevels, level: MaturityLevel): number {
  const total = levelTotal(levels);
  return total === 0 ? 0 : levels.mastery[level] / total;
}

/** The deck's mastery score as a whole number: 100 only when every card is mastered. */
export function masteryPercent(levels: DeckLevels): number {
  const share = MATURITY_LEVELS.reduce((sum, level) => sum + masteryShare(levels, level), 0);
  return Math.floor(share * 100 + 1e-9);
}

/** The end of each forecast day, as stored due dates compare: day 0 ends where day 1 starts. */
export function forecastBounds(now: Date, nextDayStartsAt: number, days = FORECAST_DAYS): string[] {
  const start = studyDayStart(now, nextDayStartsAt);
  return Array.from({ length: days }, (_, day) =>
    new Date(start.getFullYear(), start.getMonth(), start.getDate() + day + 1, start.getHours()).toISOString()
  );
}

type QueryService = Pick<IDatabaseService, "querySql">;

type ReviewedLevel = Exclude<MaturityLevel, "new">;

type LevelRow = { deck_id: string; fresh: number } & Record<ReviewedLevel | `m_${ReviewedLevel}`, number>;

/** Levels per deck, for every deck or only the given ones. */
export async function loadDeckLevels(
  service: QueryService,
  onlyDeckIds?: readonly string[]
): Promise<Map<string, DeckLevels>> {
  const d = MATURITY_LEVEL_DAYS;
  const bands: [ReviewedLevel, string, number[]][] = [
    ["learning", "stability < ?", [d.young]],
    ["young", "stability >= ? AND stability < ?", [d.young, d.mature]],
    ["mature", "stability >= ? AND stability < ?", [d.mature, d.strong]],
    ["strong", "stability >= ? AND stability < ?", [d.strong, d.mastered]],
    ["mastered", "stability >= ?", [d.mastered]],
  ];
  const mastery = masterySql("stability");
  const columns = bands.flatMap(([level, band]) => [
    `SUM(CASE WHEN state = 'review' AND ${band} THEN 1 ELSE 0 END) AS ${level}`,
    `SUM(CASE WHEN state = 'review' AND ${band} THEN ${mastery} ELSE 0 END) AS m_${level}`,
  ]);
  const only = onlyDeckIds ? `WHERE deck_id IN (${onlyDeckIds.map(() => "?").join(", ") || "NULL"})` : "";
  const rows = await service.querySql<LevelRow>(
    `SELECT deck_id, SUM(CASE WHEN state = 'new' THEN 1 ELSE 0 END) AS fresh, ${columns.join(", ")}
    FROM flashcards ${only} GROUP BY deck_id`,
    [...bands.flatMap(([, , params]) => [...params, ...params]), ...(onlyDeckIds ?? [])],
    { asObject: true }
  );
  return new Map(
    rows.map((row) => {
      const levels = emptyLevels();
      levels.count.new = row.fresh ?? 0;
      for (const [level] of bands) {
        levels.count[level] = row[level] ?? 0;
        levels.mastery[level] = row[`m_${level}`] ?? 0;
      }
      return [row.deck_id, levels];
    })
  );
}

/** Review cards coming due on each day, overdue ones on day 0; suspended cards and archived decks are left out. */
export async function loadDeckForecasts(
  service: QueryService,
  bounds: readonly string[]
): Promise<Map<string, number[]>> {
  if (bounds.length === 0) return new Map();
  const ladder = bounds.map((_, day) => `WHEN due_date < ? THEN ${day}`).join(" ");
  const rows = await service.querySql<{ deck_id: string; day: number; n: number }>(
    `SELECT deck_id, CASE ${ladder} END AS day, COUNT(*) AS n
    FROM flashcards
    WHERE state = 'review' AND suspended_at IS NULL AND ${NOT_ARCHIVED} AND due_date < ?
    GROUP BY deck_id, day`,
    [...bounds, bounds[bounds.length - 1]],
    { asObject: true }
  );
  const byDeck = new Map<string, number[]>();
  for (const row of rows) {
    const days = byDeck.get(row.deck_id) ?? new Array<number>(bounds.length).fill(0);
    days[row.day] = row.n;
    byDeck.set(row.deck_id, days);
  }
  return byDeck;
}

/** Due cards per deck that fell due before today's study day began, or before `before`, as the deck list counts due cards. */
export async function loadDeckLateCounts(
  service: QueryService,
  now: Date,
  nextDayStartsAt: number,
  before: string = studyDayStart(now, nextDayStartsAt).toISOString()
): Promise<Map<string, number>> {
  const nowIso = now.toISOString();
  const rows = await service.querySql<{ deck_id: string; n: number }>(
    `SELECT deck_id, COUNT(*) AS n FROM flashcards
    WHERE state = 'review' AND suspended_at IS NULL AND ${NOT_ARCHIVED} AND due_date < ? AND due_date <= ?
      AND (buried_until IS NULL OR buried_until <= ?)
    GROUP BY deck_id`,
    [before, nowIso, nowIso],
    { asObject: true }
  );
  return new Map(rows.map((row) => [row.deck_id, row.n]));
}

/** A deck's due and new cards at each of several instants, before daily limits. */
export interface OpenCountsAt {
  due: number[];
  fresh: number[];
}

/** Due and new cards per deck as the deck list counts them at each bound: not suspended, and any bury lifted by then. */
export async function loadDeckOpenCountsAt(
  service: QueryService,
  bounds: readonly string[]
): Promise<Map<string, OpenCountsAt>> {
  if (bounds.length === 0) return new Map();
  const ladder = bounds.map((_, step) => `WHEN opens <= ? THEN ${step}`).join(" ");
  const rows = await service.querySql<{ deck_id: string; state: string; step: number; n: number }>(
    `SELECT deck_id, state, CASE ${ladder} END AS step, COUNT(*) AS n
    FROM (
      SELECT deck_id, state,
        CASE WHEN state = 'review' THEN MAX(due_date, COALESCE(buried_until, '')) ELSE COALESCE(buried_until, '') END AS opens
      FROM flashcards
      WHERE suspended_at IS NULL AND ${NOT_ARCHIVED} AND state IN ('new', 'review')
    )
    WHERE opens <= ?
    GROUP BY deck_id, state, step`,
    [...bounds, bounds[bounds.length - 1]],
    { asObject: true }
  );
  const byDeck = new Map<string, OpenCountsAt>();
  for (const row of rows) {
    const counts = byDeck.get(row.deck_id) ?? {
      due: new Array<number>(bounds.length).fill(0),
      fresh: new Array<number>(bounds.length).fill(0),
    };
    (row.state === "review" ? counts.due : counts.fresh)[row.step] += row.n;
    byDeck.set(row.deck_id, counts);
  }
  for (const counts of byDeck.values())
    for (let step = 1; step < bounds.length; step++) {
      counts.due[step] += counts.due[step - 1];
      counts.fresh[step] += counts.fresh[step - 1];
    }
  return byDeck;
}

/** Levels and forecast of a card list, for custom decks, whose cards come from many decks. */
export function summarizeCards(
  cards: readonly Pick<Flashcard, "state" | "stability" | "dueDate" | "suspendedAt">[],
  bounds: readonly string[]
): { levels: DeckLevels; forecast: number[] } {
  const levels = emptyLevels();
  const forecast = new Array<number>(bounds.length).fill(0);
  for (const card of cards) {
    const level = maturityLevelOf(card);
    levels.count[level] += 1;
    levels.mastery[level] += cardMastery(card);
    if (card.state !== "review" || card.suspendedAt) continue;
    const day = bounds.findIndex((end) => card.dueDate < end);
    if (day >= 0) forecast[day] += 1;
  }
  return { levels, forecast };
}

export interface RecentDeck {
  deckId: string;
  /** When its latest session with at least one review started. */
  at: string;
}

/** Decks and custom decks by their latest session that reviewed something, newest first. */
export async function loadRecentDecks(service: QueryService, limit = 12): Promise<RecentDeck[]> {
  const rows = await service.querySql<{ deck_id: string; at: string }>(
    `SELECT deck_id, MAX(started_at) AS at FROM review_sessions
    WHERE done_unique > 0 GROUP BY deck_id ORDER BY at DESC LIMIT ?`,
    [limit],
    { asObject: true }
  );
  return rows.map((row) => ({ deckId: row.deck_id, at: row.at }));
}

type NodeService = Pick<IDatabaseService, "querySql" | "getFlashcardsForCustomDeck">;
type NodeShape = Pick<TreeNode, "kind" | "fileDeck" | "group" | "customDeck" | "deckIds">;

/** The deck ids a deck list node stands for; a folder's exam decks are left out, as they never leave new. */
function nodeStudyDeckIds(node: NodeShape, examDeckIds: ReadonlySet<string>): string[] {
  const own = node.fileDeck ? [node.fileDeck.id] : (node.group?.deckIds ?? node.deckIds);
  return node.kind === "leaf" ? own : own.filter((id) => !examDeckIds.has(id));
}

/** A node's levels summed from levels already loaded per deck; null for a custom deck, which isn't per deck. */
export function sumNodeLevels(
  all: ReadonlyMap<string, DeckLevels>,
  node: NodeShape,
  examDeckIds: ReadonlySet<string> = new Set()
): DeckLevels | null {
  if (node.customDeck) return null;
  return nodeStudyDeckIds(node, examDeckIds).reduce((sum, id) => addLevels(sum, all.get(id)), emptyLevels());
}

/** One deck list node's levels: its decks summed, or a custom deck's own cards. */
export async function loadNodeLevels(
  service: NodeService,
  node: NodeShape,
  examDeckIds: ReadonlySet<string> = new Set()
): Promise<DeckLevels> {
  if (node.customDeck) return summarizeCards(await service.getFlashcardsForCustomDeck(node.customDeck.id), []).levels;
  const ids = nodeStudyDeckIds(node, examDeckIds);
  const some = await loadDeckLevels(service, ids);
  return ids.reduce((sum, id) => addLevels(sum, some.get(id)), emptyLevels());
}

/** One deck list node's levels and forecast, read together for a deck's detail view. */
export async function loadNodeNumbers(
  service: NodeService,
  node: NodeShape,
  bounds: readonly string[],
  examDeckIds: ReadonlySet<string> = new Set()
): Promise<{ levels: DeckLevels; forecast: number[] }> {
  if (node.customDeck) return summarizeCards(await service.getFlashcardsForCustomDeck(node.customDeck.id), bounds);
  const ids = nodeStudyDeckIds(node, examDeckIds);
  const [levels, forecasts] = await Promise.all([loadDeckLevels(service, ids), loadDeckForecasts(service, bounds)]);
  return {
    levels: ids.reduce((sum, id) => addLevels(sum, levels.get(id)), emptyLevels()),
    forecast: ids.reduce((sum, id) => addForecast(sum, forecasts.get(id)), new Array<number>(bounds.length).fill(0)),
  };
}
