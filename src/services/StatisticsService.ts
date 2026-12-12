import type { IDatabaseService, ILogger } from "../database/DatabaseService.interface";
import {
  type Statistics,
  type DailyStats,
  type Flashcard,
  type DeckProfile,
  type DeckStats,
  type DeckGroup,
  DEFAULT_DECK_PROFILE,
  type ForecastData,
  type HeldLevel,
  HELD_LEVELS,
  MATURE_STABILITY_DAYS,
  MATURITY_LEVEL_DAYS,
  type MaturityLevel,
  isCardMature,
} from "../database/types";
import type { DecksSettings } from "../settings";
import { FSRS, reviewStateOf } from "../algorithm/fsrs";
import {
  DEFAULT_FSRS_PARAMETERS,
  getMaxIntervalDaysForProfile,
  getMinMinutesForProfile,
  usableTrainedWeights,
  validateRequestRetention,
} from "../algorithm/fsrs-weights";
import {
  addCalendarDays,
  getLocalDateSQL,
  getLocalHourSQL,
  getStudyDaySQL,
  studyDayKey,
  studyDayStart,
  studyDayStartAfter,
  toLocalDateString,
} from "../utils/date-utils";
import { yieldToUI } from "../utils/ui";
import { customScope, deckScope, isCustomSelection, type CardScope, type StatisticsSelection } from "./statistics-scope";
import { buildScopeTree, type ScopeNode } from "../utils/stats-scope";
import { tagScopeFromSettings } from "../utils/deck-tags";
import { isDirectoryDeckPath } from "./directory/ids";
import { directoryPackageLabel, directoryRecordRef } from "./directory/DirectoryStore";
import { newCardLimit, planNewCards } from "../utils/daily-limits";
import {
  blendGradeSplit,
  fsrs6SimulationModel,
  fsrs7SimulationModel,
  simulateStudy as runSimulation,
  type AnySimulationDeck,
  type GradeSplit,
  type SimulatedDay,
  type SimulationCard,
} from "./study-simulation";
import { fsrs7Recall, type Fsrs7MemoryState } from "../algorithm/fsrs7";
import { activeModelSets, deckModel, type ActiveModelSets, type DeckModel } from "../algorithm/deck-model";
import { fsrs7FromS90, fsrs7MemoryFromHistory, type Fsrs7Memory, type MemoryReview } from "../algorithm/fsrs7-memory";
import { allMemoryReviews } from "./memory-history";
import { isReverseCardId } from "./ReverseCards";
import { localDayKeySQL, localDayOfKey } from "../utils/local-days";
import {
  REVIEW_TOTALS_STATE_SQL,
  reviewTotalsReadSQL,
  reviewTotalsSelect,
  reviewTotalsState,
  type SchemaEntry,
} from "../database/review-totals";
import {
  QUARTER_HOUR_MS,
  REVIEW_QUARTER_HOUR_COLUMNS,
  REVIEW_QUARTER_HOURS_STATE_SQL,
  REVIEW_QUARTER_HOURS_UNPLACED_SQL,
  heldLevelColumn,
  levelBandSql,
  quarterHourContributions,
  quarterHourKey,
  quarterHourKeySQL,
  quarterHourRangesSQL,
  reviewQuarterHoursState,
} from "../database/review-quarter-hours";
import type {
  DailyStatsRow,
  AnswerButtonStatsRow,
  PaceStatsRow,
  ForecastRow,
  CountResult,
  SqlJsValue,
} from "../database/sql-types";

/** A simulated study day, by its local date. */
export interface StudySimulationDay extends SimulatedDay {
  date: string;
}

export interface StudySimulation {
  days: StudySimulationDay[];
  /** How long a timed review took on average in the logs; null without timed reviews. */
  secondsPerReview: number | null;
  totalCards: number;
  newCards: number;
}

interface SimulationCardRow {
  id: string;
  deck_id: string;
  state: string;
  stability: number;
  difficulty: number;
  last_reviewed: string | null;
  due_date: string;
}

interface GradeSplitRow {
  rating: number;
  first: number;
  later: number;
  ms: number;
  timed: number;
}

export interface TimeframeStats {
  reviews: number;
  timeSpent: number;
  newCards: number;
  learningCards: number;
  reviewCards: number;
  correctRate: number;
}

export interface FutureDueData {
  date: string;
  dueCount: number;
}

export interface BacklogForecastData {
  date: string;
  scheduledDue: number;
  projectedBacklog: number;
}

// A card the forecast counts: a review card neither suspended nor still buried.
function isSchedulable(card: Flashcard, now: Date): boolean {
  if (card.state !== "review" || card.suspendedAt) return false;
  return !card.buriedUntil || new Date(card.buriedUntil) <= now;
}

// A review card as the backlog simulation steps it.
interface SimCard {
  stability: number;
  difficulty: number;
  lastReview: number;
  nextDue: number;
}

const byDue = (a: SimCard, b: SimCard) => a.nextDue - b.nextDue;

// The day `ms` falls in, for `bounds[0] <= ms < bounds[bounds.length - 1]`.
function dayIndex(bounds: number[], ms: number): number {
  let lo = 0;
  let hi = bounds.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (bounds[mid] <= ms) lo = mid;
    else hi = mid;
  }
  return lo;
}

// Whether two times show the same hour and minute on the clock.
function sameWallClock(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getHours() === y.getHours() && x.getMinutes() === y.getMinutes();
}

// The forecast assumes every review is answered "Good".
const GOOD = 3;

/**
 * One deck over the study days starting at each of `bounds` (its last entry is the window's end). Each day the
 * cards due so far queue oldest first; up to the day's capacity is reviewed by the deck's FSRS, and the rest wait.
 */
function simulateDeckBacklog(
  cards: Flashcard[],
  bounds: number[],
  fsrs: FSRS,
  capacity: number,
  todayCapacity: number
): { due: number; backlog: number }[] {
  const days = bounds.length - 1;
  // A day the clocks moved its start or end on is left to the scheduler's own day rules.
  const regular = bounds.slice(0, days).map((ms, day) => sameWallClock(ms, bounds[day + 1]));
  const arriving: SimCard[][] = Array.from({ length: days }, () => []);
  let waiting: SimCard[] = [];
  for (const card of cards) {
    const nextDue = new Date(card.dueDate).getTime();
    if (!Number.isFinite(nextDue) || nextDue >= bounds[days]) continue;
    const reviewed = card.lastReviewed ? new Date(card.lastReviewed).getTime() : NaN;
    const sim: SimCard = { ...reviewStateOf(card), lastReview: reviewed, nextDue };
    // Already studied today and due again within it: like a simulated return, it waits for tomorrow.
    if (reviewed >= bounds[0] && nextDue < bounds[1]) sim.nextDue = bounds[1];
    if (sim.nextDue >= bounds[days]) continue;
    if (sim.nextDue < bounds[0]) waiting.push(sim);
    else arriving[dayIndex(bounds, sim.nextDue)].push(sim);
  }
  waiting.sort(byDue);

  // Reviews allowed by the end of each day, from the exact running total so an average's fractions never drift.
  const allowedBy = (day: number) =>
    day < 0 ? 0 : Math.floor(Math.round((todayCapacity + day * capacity) * 1e6) / 1e6);
  const out: { due: number; backlog: number }[] = [];
  for (let day = 0; day < days; day++) {
    const dayStart = bounds[day];
    const dayEnd = bounds[day + 1];
    const today = arriving[day];
    arriving[day] = [];
    const reviews = Math.min(allowedBy(day) - allowedBy(day - 1), waiting.length + today.length);
    // Oldest first: the cards already waiting, then today's by due time, which only matters when some wait.
    if (reviews < waiting.length + today.length) today.sort(byDue);
    const queue = waiting.length > 0 ? waiting.concat(today) : today;

    for (let i = 0; i < reviews; i++) {
      const card = queue[i];
      const at = Math.max(card.nextDue, dayStart);
      // Without a last review the scheduler steps a card as if reviewed just now.
      const last = Number.isFinite(card.lastReview) ? card.lastReview : at;
      const sameStudyDay = regular[day]
        ? last >= dayStart && last < dayEnd
        : fsrs.isSameStudyDay(new Date(last), new Date(at));
      const next = fsrs.reviewStep(card, GOOD, Math.max(0, (at - last) / 86400000), sameStudyDay);
      card.stability = next.stability;
      card.difficulty = next.difficulty;
      card.lastReview = at;
      const minutes = fsrs.reviewIntervalMinutes(next.stability, GOOD);
      // Due as the scheduler sets it: a day-scale interval from the start of the study day its exact time falls in.
      const due = fsrs.dueAfter(new Date(at), minutes).getTime();
      // The review limit counts a card once a study day, so a return within it waits for the next.
      card.nextDue = Math.max(due, dayEnd);
      if (card.nextDue < bounds[days]) arriving[dayIndex(bounds, card.nextDue)].push(card);
    }
    waiting = reviews > 0 ? queue.slice(reviews) : queue;
    out.push({ due: today.length, backlog: waiting.length });
  }
  return out;
}

/** The FROM clause and deck condition that read the review logs of a set of decks; both bind the deck ids once. */
interface ReviewLogSource {
  from: string;
  inDecks: string;
  /** Read card by card through the card index rather than in storage order. */
  byCard: boolean;
}

interface CardShareRow {
  chosen: number;
  total: number;
}

/** Reviews the kept quarter hours count for a read; those outside its scope are taken away. */
interface QuarterHourScope {
  /** Condition on `rl` for the reviews in scope; '' for every review. */
  inScope: string;
  /** The parameters its conditions take, once each. */
  params: SqlJsValue[];
  /** Ids of the cards with reviews the scope leaves out; null when there are none. */
  outside: string | null;
}

/** Reviews from `lo` to `hi` (ISO), each end in or out; a null `hi` reaches past every review. */
interface ReviewSpan {
  lo: string;
  loIn: boolean;
  hi: string | null;
  hiIn: boolean;
}

/** Above every quarter-hour key and every stored timestamp. */
const ABOVE_ALL = "~";

interface SpanPieces {
  quarters: { span: number; lo: string; hi: string }[];
  logs: { span: number; lo: string; loIn: boolean; hi: string; hiIn: boolean }[];
}

/** Each span's whole quarter hours, and the parts at its ends that only the logs can answer. */
function spanPieces(spans: ReviewSpan[]): SpanPieces {
  const pieces: SpanPieces = { quarters: [], logs: [] };
  spans.forEach((span, i) => {
    const lo = Date.parse(span.lo);
    const hi = span.hi === null ? Infinity : Date.parse(span.hi);
    const first = (span.loIn ? Math.ceil(lo / QUARTER_HOUR_MS) : Math.floor(lo / QUARTER_HOUR_MS) + 1) * QUARTER_HOUR_MS;
    const last = Math.floor(hi / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
    if (!(first < last)) {
      pieces.logs.push({ span: i, lo: span.lo, loIn: span.loIn, hi: span.hi ?? ABOVE_ALL, hiIn: span.hiIn });
      return;
    }
    if (!(span.loIn && first === lo)) {
      pieces.logs.push({ span: i, lo: span.lo, loIn: span.loIn, hi: new Date(first).toISOString(), hiIn: false });
    }
    pieces.quarters.push({ span: i, lo: quarterHourKey(first), hi: span.hi === null ? ABOVE_ALL : quarterHourKey(last) });
    if (span.hi !== null && !(last === hi && !span.hiIn)) {
      pieces.logs.push({ span: i, lo: new Date(last).toISOString(), loIn: true, hi: span.hi, hiIn: span.hiIn });
    }
  });
  return pieces;
}

/** The screen's per-day sums, in the order readWindowSegments returns them. */
const SCREEN_COLUMNS = REVIEW_QUARTER_HOUR_COLUMNS.slice(0, 15);
const HELD_COLUMNS = HELD_LEVELS.map(heldLevelColumn);

/** A stretch of one day's reviews from its sums, in SCREEN_COLUMNS order. */
function windowPart(segment: WindowSegment, sums: number[]): WindowPart {
  const [reviews, timeMs, paced, pacedMs, newCards, learningCards, reviewCards, r1, r2, r3, r4, again, hard, good, easy] = sums;
  return {
    ...segment.flags,
    day: segment.day,
    reviews, timeMs, paced, pacedMs, newCards, learningCards, reviewCards,
    ratings: [r1, r2, r3, r4],
    labels: { again, hard, good, easy },
  };
}

/** A full read of the review logs pays off once the decks hold 1/4 of the cards or more. */
const SCAN_SHARE_DENOMINATOR = 4;
/** How long the overall statistics' pass can still serve the retention call that follows. */
const PASS_REUSE_MS = 5_000;
/** How long a custom deck's resolved rules serve the reads of one screen. */
const SCOPE_REUSE_MS = 5_000;

/** Decks by id (every deck when empty), a custom deck, or a scope already resolved. */
export type StatisticsScope = StatisticsSelection | CardScope;

function isCardScope(scope: StatisticsScope): scope is CardScope {
  return !Array.isArray(scope) && "on" in scope;
}

/** How far back an all-time activity count resolves offsets itself. */
const ALL_TIME_DAY_KEYS_MS = 10 * 365 * 24 * 60 * 60 * 1000;
/** How far past now the day keys' offsets reach, for clocks a little ahead. */
const DAY_KEY_MARGIN_MS = 2 * 24 * 60 * 60 * 1000;

/** The local-day key over reviewed_at for reviews since `from`. */
function reviewDayKey(column: string, from: Date, now: Date): string {
  return localDayKeySQL(column, from, new Date(now.getTime() + DAY_KEY_MARGIN_MS));
}

/** Rows summed into their local days, in day order (no day first, as SQL sorts NULL). */
function foldDays<Row, Day>(rows: Row[], dayOf: (row: Row) => string | null, add: (day: Day | undefined, row: Row) => Day): Map<string, Day> {
  const days = new Map<string | null, Day>();
  for (const row of rows) {
    const day = dayOf(row);
    days.set(day, add(days.get(day), row));
  }
  const sorted = [...days.entries()].sort(([a], [b]) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1));
  return new Map(sorted) as Map<string, Day>;
}

const RATING_KEYS = ["again", "hard", "good", "easy"] as const;

function daysBefore(now: Date, days: number): Date {
  const start = new Date(now);
  start.setDate(start.getDate() - days);
  return start;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Explicit dates for the statistics, from `start` to `end`. */
export interface StatisticsRange {
  start: Date;
  end: Date;
}

/** "week", "30days", "3months", "12months", "all", or explicit dates. */
export type StatisticsTimeframe = string | StatisticsRange;

const NAMED_TIMEFRAME_DAYS: Record<string, number> = { week: 7, "30days": 30, "3months": 90, "12months": 365 };

/** The overview's answer-button and pace window; "all" has no start, anything unrecognised is 30 days. */
interface OverviewPeriod {
  days: number | null;
  start: string;
  end: string;
}

function overviewPeriod(timeframe: StatisticsTimeframe, now: Date): OverviewPeriod {
  if (typeof timeframe !== "string") {
    const days = Math.max(1, Math.round((timeframe.end.getTime() - timeframe.start.getTime()) / DAY_MS));
    return { days, start: timeframe.start.toISOString(), end: timeframe.end.toISOString() };
  }
  const days = timeframe === "all" ? null : (NAMED_TIMEFRAME_DAYS[timeframe] ?? 30);
  const start = new Date(days === null ? 0 : now.getTime() - days * DAY_MS).toISOString();
  return { days, start, end: now.toISOString() };
}

/** Reviewed cards at each level at one moment. */
export interface KnowledgePoint {
  at: string;
  levels: Record<HeldLevel, number>;
}

/** What the reviews of a stretch of days add up to. */
export interface PeriodSummary {
  retention: TrueRetentionStats;
  /** Cards studied for the first time; over all time, every card studied. */
  learned: number;
  /** The decks' desired retention in percent, weighted by their studied cards; null with none studied. */
  target: number | null;
}

/** Where the recall bands start, lowest first: under 50%, 50–70%, 70–85%, 85–95%, 95% and up. */
export const RECALL_BANDS: readonly number[] = [0.5, 0.7, 0.85, 0.95];

/** The studied cards of a scope and their chance of recall now. */
export interface RecallToday {
  /** Cards neither new nor suspended that have a memory to read. */
  cards: number;
  /** The sum of their recall chances: how many they would recall now. */
  expected: number;
  /** Cards in each of RECALL_BANDS, lowest first. */
  bands: number[];
}

/** Where the prediction bands start, lowest first: under 70%, 70–80%, 80–90%, 90–95%, 95% and up. */
export const PREDICTION_BANDS: readonly number[] = [0.7, 0.8, 0.9, 0.95];
/** Fewer reviews than this say too little about the predictions. */
export const PREDICTION_CHECK_MIN_REVIEWS = 20;
/** Remembered more than this many points below the expected share reads as falling short of it. */
export const PREDICTION_SHORT_POINTS = 5;

/** Whether the share remembered falls short of the expected one, both rounded to whole points. */
export function predictionFallsShort(check: Pick<PredictionCheck, "expected" | "actual">): boolean {
  return Math.round(check.expected * 100) - Math.round(check.actual * 100) > PREDICTION_SHORT_POINTS;
}

export interface PredictionBand {
  reviews: number;
  remembered: number;
}

/** The memory model a review log names in its weights version. */
export interface PredictionModel {
  fsrs: 6 | 7;
  trained: boolean;
}

/** Recall chances logged at reviews a day or more apart, against what was remembered. */
export interface PredictionCheck {
  reviews: number;
  /** Mean logged recall chance, 0 to 1. */
  expected: number;
  /** Share answered Hard, Good or Easy, 0 to 1. */
  actual: number;
  /** Reviews in each of PREDICTION_BANDS, lowest first. */
  bands: PredictionBand[];
  /** Mean log loss of the logged chances; null without reviews. */
  logLoss: number | null;
  /** The model behind every review, or null when several or an unknown one made them. */
  model: PredictionModel | null;
}

/** The model a weights version such as "TRAINED-v7" or "STANDARD-v6" names; null for any other. */
export function predictionModelOf(version: string): PredictionModel | null {
  const match = /^([A-Z]+)-v([67])$/.exec(version);
  return match ? { fsrs: match[2] === "7" ? 7 : 6, trained: match[1] === "TRAINED" } : null;
}

/** The band `value` falls in, as an index into the bands `starts` begins. */
function bandOf(value: number, starts: readonly number[]): number {
  let band = 0;
  while (band < starts.length && value >= starts[band]) band++;
  return band;
}

function bandSql(column: string, starts: readonly number[]): string {
  return `CASE ${starts.map((start, i) => `WHEN ${column} < ${start} THEN ${i}`).join(" ")} ELSE ${starts.length} END`;
}

/** Logged chances this close to 0 or 1 are scored as if they were this close. */
const LOG_LOSS_CLAMP = 1e-4;

interface PredictionRow {
  band: number;
  version: string;
  chance: number;
  reviews: number;
  remembered: number;
  predicted: number;
}

/** A studied card as the memory models read it. */
interface MemoryCardRow {
  id: string;
  deck_id: string;
  stability: number;
  difficulty: number;
  last_reviewed: string | null;
}

/** A card's FSRS-7 memory: replayed from its history, else seeded from its stored state; null with neither. */
function fsrs7MemoryOfRow(row: Omit<MemoryCardRow, "deck_id">, history: readonly MemoryReview[], weights: number[]): Fsrs7Memory | null {
  const last = row.last_reviewed ? new Date(row.last_reviewed).getTime() : NaN;
  return (
    fsrs7MemoryFromHistory(history, weights) ??
    (row.stability > 0 && Number.isFinite(last)
      ? { state: fsrs7FromS90(row.stability, row.difficulty, weights), lastReviewedAt: last }
      : null)
  );
}

/** Each deck's memory model as the scheduler picks it; weight sets and histories are read once, when first needed. */
interface DeckModels {
  of(profile: Pick<DeckProfile, "fsrs">): Promise<DeckModel>;
  histories(): Promise<Map<string, MemoryReview[]>>;
}

/** Cards between two yields while recall is computed card by card. */
const RECALL_YIELD_EVERY = 2_000;

/** Cards already late, then review cards coming due on each study day from today. */
export interface DueForecast {
  late: number;
  days: ForecastData[];
}

export interface TroubleCard {
  id: string;
  deckId: string;
  front: string;
  lapses: number;
}

/** Leeches counted once per note, most lapses first. */
export interface TroubleCards {
  total: number;
  cards: TroubleCard[];
}

/** Most points the knowledge chart samples; longer spans step further apart. */
const KNOWLEDGE_MAX_POINTS = 60;

/** The moments the knowledge chart samples, `start` and `end` included: daily, weekly, or wider steps for long spans. */
export function knowledgePoints(start: Date, end: Date): Date[] {
  const span = end.getTime() - start.getTime();
  if (span <= 0) return [new Date(end)];
  const days = span / DAY_MS;
  const step = days <= 45 ? 1 : days <= 400 ? 7 : Math.ceil(days / KNOWLEDGE_MAX_POINTS / 7) * 7;
  const points: Date[] = [];
  for (let k = 0; ; k++) {
    const at = addCalendarDays(end, -k * step);
    if (at.getTime() <= start.getTime()) break;
    points.push(at);
  }
  points.push(new Date(start));
  return points.reverse();
}

/** The level of a card's state and stability, as maturityLevelOf reads them. */
function levelSql(state: string, stability: string): string {
  const d = MATURITY_LEVEL_DAYS;
  return `CASE WHEN ${state} = 'new' THEN 'new'
    WHEN ${stability} >= ${d.mastered} THEN 'mastered' WHEN ${stability} >= ${d.strong} THEN 'strong'
    WHEN ${stability} >= ${d.mature} THEN 'mature' WHEN ${stability} >= ${d.young} THEN 'young' ELSE 'learning' END`;
}

function emptyHeld(): Record<HeldLevel, number> {
  return { learning: 0, young: 0, mature: 0, strong: 0, mastered: 0 };
}

function isHeldLevel(level: string): level is HeldLevel {
  return (HELD_LEVELS as readonly string[]).includes(level);
}

function addDaily(
  sum: DailyStatsSum | undefined,
  row: { reviews: number; total_time_ms: number | null; new_cards: number; learning_cards: number; review_cards: number },
  correct: number
): DailyStatsSum {
  return {
    count: (sum?.count ?? 0) + (row.reviews || 0),
    timeMs: (sum?.timeMs ?? 0) + (row.total_time_ms || 0),
    newCards: (sum?.newCards ?? 0) + (row.new_cards || 0),
    learningCards: (sum?.learningCards ?? 0) + (row.learning_cards || 0),
    reviewCards: (sum?.reviewCards ?? 0) + (row.review_cards || 0),
    correct: (sum?.correct ?? 0) + correct,
  };
}

function dailyDetails(sums: Map<string, DailyStatsSum>): Map<string, DailyDetail> {
  const details = new Map<string, DailyDetail>();
  for (const [date, sum] of sums) {
    details.set(date, {
      count: sum.count,
      totalTimeSeconds: sum.timeMs / 1000,
      newCards: sum.newCards,
      learningCards: sum.learningCards,
      reviewCards: sum.reviewCards,
      correctRate: sum.count > 0 ? (sum.correct / sum.count) * 100 : 0,
    });
  }
  return details;
}

function emptyStatistics(): Statistics {
  return {
    dailyStats: [],
    cardStats: { new: 0, review: 0, mature: 0, total: 0 },
    reviewStats: { totalReviews: 0, totalTimeMs: 0 },
    answerButtons: { again: 0, hard: 0, good: 0, easy: 0 },
    retentionRate: 0,
    intervals: [],
    forecast: [],
    averagePace: 0,
    totalReviewTime: 0,
  };
}

interface DailyDetail {
  count: number;
  totalTimeSeconds: number;
  newCards: number;
  learningCards: number;
  reviewCards: number;
  correctRate: number;
}

/** The overview's parts that read review logs. */
interface ReviewYear {
  daily: Map<string, DailyDetail>;
  answers: RatingCounts;
  pace: { averagePace: number; totalTime: number };
}

/** Where each window starts (the period also ends), in ms. */
interface WindowStarts {
  daily: number;
  periodStart: number;
  periodEnd: number;
  rating: number;
  activity: number;
}

/** Which windows a stretch of reviews falls in. */
interface WindowFlags {
  daily: boolean;
  period: boolean;
  rating: boolean;
  activity: boolean;
}

/** Part of one local day inside the same windows, as ISO bounds [lo, hi). */
interface WindowSegment {
  day: string;
  lo: string;
  hi: string;
  flags: WindowFlags;
}

/** What one stretch of reviews adds to each part of the screen. */
interface WindowPart extends WindowFlags {
  day: string | null;
  reviews: number;
  timeMs: number;
  paced: number;
  pacedMs: number;
  newCards: number;
  learningCards: number;
  reviewCards: number;
  ratings: [number, number, number, number];
  labels: RatingCounts;
}

/** Local days from `from` to `until`, cut wherever a window starts and just after the period ends. */
function windowSegments(starts: WindowStarts, from: number, until: number): WindowSegment[] {
  const cuts = new Set<number>([from, until]);
  for (const cut of [starts.daily, starts.periodStart, starts.periodEnd + 1, starts.rating, starts.activity]) {
    if (cut > from && cut < until) cuts.add(cut);
  }
  const midnight = new Date(from);
  midnight.setHours(0, 0, 0, 0);
  for (;;) {
    midnight.setDate(midnight.getDate() + 1);
    midnight.setHours(0, 0, 0, 0);
    if (midnight.getTime() >= until) break;
    cuts.add(midnight.getTime());
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  return sorted.slice(0, -1).map((lo, i) => ({
    day: toLocalDateString(new Date(lo)),
    lo: new Date(lo).toISOString(),
    hi: new Date(sorted[i + 1]).toISOString(),
    flags: {
      daily: lo >= starts.daily,
      period: lo >= starts.periodStart && lo <= starts.periodEnd,
      rating: lo >= starts.rating,
      activity: lo >= starts.activity,
    },
  }));
}

/** The screen's review-log parts from every stretch's sums. */
function screenWindows(parts: WindowPart[]): { year: ReviewYear; byRating: Map<string, RatingCounts>; activity: Map<string, number> } {
  const daily = dailyDetails(
    foldDays(
      parts.filter((part) => part.daily),
      (part) => part.day,
      (sum: DailyStatsSum | undefined, part) =>
        addDaily(
          sum,
          {
            reviews: part.reviews,
            total_time_ms: part.timeMs,
            new_cards: part.newCards,
            learning_cards: part.learningCards,
            review_cards: part.reviewCards,
          },
          part.ratings[2] + part.ratings[3]
        )
    )
  );
  const answers = { again: 0, hard: 0, good: 0, easy: 0 };
  let paced = 0;
  let pacedMs = 0;
  for (const part of parts) {
    if (!part.period) continue;
    for (const label of RATING_KEYS) answers[label] += part.labels[label];
    paced += part.paced;
    pacedMs += part.pacedMs;
  }
  const byRating = foldDays(
    parts.filter((part) => part.rating),
    (part) => part.day,
    (counts: RatingCounts | undefined, part) => {
      const sum = counts ?? { again: 0, hard: 0, good: 0, easy: 0 };
      RATING_KEYS.forEach((label, i) => (sum[label] += part.ratings[i]));
      return sum;
    }
  );
  const activity = foldDays(
    parts.filter((part) => part.activity),
    (part) => part.day,
    (count: number | undefined, part) => (count ?? 0) + part.reviews
  );
  const pace = { averagePace: paced > 0 ? pacedMs / 1000 / paced : 0, totalTime: pacedMs / 1000 };
  return { year: { daily, answers, pace }, byRating, activity };
}

interface ReviewWindowRow {
  day_key: string | null;
  rating: number;
  rating_label: string;
  in_daily: number;
  in_period: number;
  in_rating: number;
  in_activity: number;
  reviews: number;
  total_time_ms: number | null;
  paced: number;
  paced_ms: number | null;
  new_cards: number;
  learning_cards: number;
  review_cards: number;
}

export interface RatingCounts {
  again: number;
  hard: number;
  good: number;
  easy: number;
}

export interface StatisticsScreen {
  overall: Statistics;
  byRating: Map<string, RatingCounts>;
  retention: TrueRetentionStats;
  activity: Map<string, number>;
}

interface RetentionRate {
  passed: number;
  total: number;
  rate: number;
}

export interface TrueRetentionStats {
  young: RetentionRate;
  mature: RetentionRate;
  all: RetentionRate;
}

interface ReviewPass {
  totalReviews: number;
  totalTimeMs: number;
  retention: TrueRetentionStats;
}

interface DailyStatsSum {
  count: number;
  timeMs: number;
  newCards: number;
  learningCards: number;
  reviewCards: number;
  correct: number;
}

interface StudyTimeRow {
  total_ms: number;
  month_ms: number;
  week_ms: number;
}

interface ReviewPassRow {
  reviews: number;
  time_ms: number;
  young_total: number;
  young_passed: number;
  mature_total: number;
  mature_passed: number;
}

interface PeriodPassRow extends ReviewPassRow {
  learned: number;
}

interface TroubleRow {
  id: string;
  deck_id: string;
  front: string;
  back: string;
  lapses: number;
}

/** Young, mature and overall retention from the summed review totals. */
function retentionOf(row: ReviewPassRow | undefined | null): TrueRetentionStats {
  const rate = (passed: number, total: number) => ({ passed, total, rate: total > 0 ? (passed / total) * 100 : 0 });
  const youngTotal = row?.young_total ?? 0;
  const youngPassed = row?.young_passed ?? 0;
  const matureTotal = row?.mature_total ?? 0;
  const maturePassed = row?.mature_passed ?? 0;
  return {
    young: rate(youngPassed, youngTotal),
    mature: rate(maturePassed, matureTotal),
    all: rate(youngPassed + maturePassed, youngTotal + matureTotal),
  };
}

export class StatisticsService {
  private db: IDatabaseService;
  private settings: DecksSettings;
  private fsrs: FSRS;
  private logger: ILogger;
  /** The pass the overall statistics just made, which the retention call of the same load takes once. */
  private passForRetention: { key: string; at: number; pass: Promise<ReviewPass> } | null = null;

  constructor(db: IDatabaseService, settings: DecksSettings, logger?: ILogger) {
    this.db = db;
    this.settings = settings;
    this.fsrs = new FSRS({ requestRetention: 0.9, profile: "STANDARD" });
    this.logger = logger ?? { debug: () => {}, error: () => {} };
  }

  private scopes = new Map<string, { at: number; scope: CardScope }>();

  /** The scope as SQL; a custom deck's rules are read again only after a few seconds. */
  private async scopeOf(scope: StatisticsScope): Promise<CardScope> {
    if (isCardScope(scope)) return scope;
    if (!isCustomSelection(scope)) return deckScope(scope);
    const kept = this.scopes.get(scope.customDeckId);
    if (kept && Date.now() - kept.at < SCOPE_REUSE_MS) return kept.scope;
    const resolved = customScope(await this.db.getCustomDeckById(scope.customDeckId), {
      leechThreshold: this.settings.review.leechThreshold,
      denseCardCharThreshold: this.settings.review.denseCardCharThreshold,
    });
    this.scopes.set(scope.customDeckId, { at: Date.now(), scope: resolved });
    return resolved;
  }

  /**
   * Review logs of the scope's cards: read in storage order when they are a quarter of the cards or more,
   * which a long history scans faster than it looks up card by card; card by card for a few.
   */
  private async logsOf(scope: CardScope): Promise<ReviewLogSource> {
    const [row] = await this.db.querySql<CardShareRow>(
      `SELECT (SELECT COUNT(*) FROM flashcards WHERE ${scope.on("")}) AS chosen,
              (SELECT COUNT(*) FROM flashcards) AS total`,
      scope.params,
      { asObject: true }
    );
    const scan = !!row && row.total > 0 && row.chosen * SCAN_SHARE_DENOMINATOR >= row.total;
    return scan
      ? { from: "review_logs rl", inDecks: `+rl.flashcard_id IN (${scope.cards})`, byCard: false }
      : { from: "review_logs rl JOIN flashcards f ON rl.flashcard_id = f.id", inDecks: scope.on("f"), byCard: true };
  }

  /**
   * Get overall statistics with deck and timeframe filters
   */
  async getOverallStatistics(
    scope: StatisticsScope = [],
    timeframe: StatisticsTimeframe = "12months",
    now: Date = new Date()
  ): Promise<Statistics> {
    const scoped = await this.scopeOf(scope);
    try {
      const period = overviewPeriod(timeframe, now);
      this.logger.debug(
        `[StatisticsService] Querying stats from ${period.start} to ${period.end} (${period.days ?? "all"} days), scope: ${scoped.all ? "all" : scoped.key}`
      );
      return await this.overallFrom(
        {
          // A year whatever the period: the activity summary's longest window is this year.
          daily: await this.getReviewsByDateDetailed(365, scoped, now),
          answers: await this.getAnswerButtonStatsForPeriod(period.start, period.end, scoped),
          pace: await this.getPaceStatsForPeriod(period.start, period.end, scoped),
        },
        scoped,
        now
      );
    } catch (error) {
      this.logger.error("Failed to get overall statistics:", error);
      return emptyStatistics();
    }
  }

  /** The overview from its review windows, with the card-side parts read here. */
  private async overallFrom(year: ReviewYear, scope: StatisticsScope, now: Date): Promise<Statistics> {
    const scoped = await this.scopeOf(scope);
    const cardCounts = await this.getCardCountsByMaturity(scoped);
    const intervalData = await this.getIntervalDistribution(scoped);
    const forecastData = await this.getForecastDueCards(30, scoped, now);
    const { again, hard, good, easy } = year.answers;
    const inPeriod = again + hard + good + easy;
    const retentionRate = inPeriod > 0 ? ((hard + good + easy) / inPeriod) * 100 : 0;
    // All time, not just the period.
    const { totalReviews, totalTimeMs } = await this.getReviewTotals(scoped);
    return {
      dailyStats: Array.from(year.daily.entries()).map(([date, stats]) => ({
        date,
        reviews: stats.count,
        timeSpent: stats.totalTimeSeconds,
        newCards: stats.newCards,
        learningCards: stats.learningCards,
        reviewCards: stats.reviewCards,
        correctRate: stats.correctRate,
      })),
      cardStats: {
        new: cardCounts.new,
        review: cardCounts.young,
        mature: cardCounts.mature,
        total: cardCounts.new + cardCounts.young + cardCounts.mature,
      },
      reviewStats: { totalReviews, totalTimeMs },
      answerButtons: year.answers,
      retentionRate,
      intervals: Array.from(intervalData.entries()).map(([interval, count]) => ({ interval, count })),
      forecast: forecastData,
      averagePace: year.pace.averagePace,
      totalReviewTime: year.pace.totalTime,
    };
  }

  /**
   * The overview, ratings by day, true retention and activity, as the separate calls give them, reading the
   * reviews of all their windows in one pass; a window reaching back to the first review takes the separate calls.
   */
  async getStatisticsScreen(
    scope: StatisticsScope,
    timeframe: StatisticsTimeframe,
    ratingDays: number,
    activityDays: number,
    now: Date = new Date()
  ): Promise<StatisticsScreen> {
    const scoped = await this.scopeOf(scope);
    const period = overviewPeriod(timeframe, now);
    if (period.days !== null && ratingDays > 0 && activityDays > 0) {
      try {
        const windows = await this.readReviewWindows(scoped, period, ratingDays, activityDays, now);
        const overall = await this.overallFrom(windows.year, scoped, now);
        const retention = await this.getTrueRetentionStats(scoped);
        return { overall, byRating: windows.byRating, retention, activity: windows.activity };
      } catch (error) {
        this.logger.error("Failed to read the statistics windows together; reading them one by one:", error);
      }
    }
    const overall = await this.getOverallStatistics(scoped, timeframe, now);
    const byRating = await this.getReviewsByDateAndRating(ratingDays, scoped, now);
    const retention = await this.getTrueRetentionStats(scoped);
    const activity = await this.getReviewCountsByDate(activityDays, scoped, now);
    return { overall, byRating, retention, activity };
  }

  /**
   * The reviews of every window from the earliest start, read once: each local day, cut at every window's start, is
   * summed through the date index; later or non-UTC reviews, and decks read card by card, are grouped by day key.
   */
  private async readReviewWindows(
    scope: StatisticsScope,
    period: OverviewPeriod,
    ratingDays: number,
    activityDays: number,
    now: Date
  ): Promise<{ year: ReviewYear; byRating: Map<string, RatingCounts>; activity: Map<string, number> }> {
    const scoped = await this.scopeOf(scope);
    const starts: WindowStarts = {
      daily: daysBefore(now, 365).getTime(),
      periodStart: Date.parse(period.start),
      periodEnd: Date.parse(period.end),
      rating: daysBefore(now, ratingDays).getTime(),
      activity: daysBefore(now, activityDays).getTime(),
    };
    const earliest = Math.min(starts.daily, starts.periodStart, starts.rating, starts.activity);
    const until = now.getTime() + DAY_KEY_MARGIN_MS;
    const parts: WindowPart[] = [];
    const kept = await this.quarterHourScope(scoped, false);
    if (kept) {
      const segments = windowSegments(starts, earliest, until);
      const spans = segments.map((segment) => ({ lo: segment.lo, loIn: true, hi: segment.hi, hiIn: false }));
      const sums = await this.sumSpans(spans, SCREEN_COLUMNS, kept);
      parts.push(...segments.map((segment, i) => windowPart(segment, sums[i])));
      const logs = kept.inScope ? { from: "review_logs rl", inDecks: kept.inScope, byCard: false } : null;
      const after = `rl.reviewed_at >= '${new Date(until).toISOString()}'`;
      parts.push(...(await this.readGroupedWindows(starts, new Date(earliest), now, logs, kept.params, after)));
      return screenWindows(parts.filter((part) => part.reviews > 0));
    }
    const logs = scoped.all ? null : await this.logsOf(scoped);
    let grouped = `rl.reviewed_at >= '${new Date(earliest).toISOString()}'`;
    if (!logs?.byCard) {
      parts.push(...(await this.readWindowSegments(windowSegments(starts, earliest, until), logs, scoped.params)));
      grouped += ` AND (rl.reviewed_at >= '${new Date(until).toISOString()}' OR substr(rl.reviewed_at, -1) <> 'Z')`;
    }
    parts.push(...(await this.readGroupedWindows(starts, new Date(earliest), now, logs, scoped.params, grouped)));
    return screenWindows(parts.filter((part) => part.reviews > 0));
  }

  private async readWindowSegments(segments: WindowSegment[], logs: ReviewLogSource | null, params: SqlJsValue[]): Promise<WindowPart[]> {
    if (segments.length === 0) return [];
    const values = segments.map((segment, i) => `(${i}, '${segment.lo}', '${segment.hi}')`).join(", ");
    const sql = `
      WITH seg(i, lo, hi) AS (VALUES ${values})
      SELECT seg.i AS i, (
        SELECT json_array(
          COUNT(*), SUM(rl.time_elapsed_ms),
          COUNT(CASE WHEN rl.time_elapsed_ms > 0 THEN 1 END), SUM(CASE WHEN rl.time_elapsed_ms > 0 THEN rl.time_elapsed_ms END),
          SUM(CASE WHEN rl.old_repetitions = 0 THEN 1 ELSE 0 END),
          SUM(CASE WHEN rl.old_repetitions > 0 AND rl.old_repetitions < 3 THEN 1 ELSE 0 END),
          SUM(CASE WHEN rl.old_repetitions >= 3 THEN 1 ELSE 0 END),
          SUM(rl.rating = 1), SUM(rl.rating = 2), SUM(rl.rating = 3), SUM(rl.rating = 4),
          SUM(rl.rating_label = 'again'), SUM(rl.rating_label = 'hard'), SUM(rl.rating_label = 'good'), SUM(rl.rating_label = 'easy'))
        FROM ${logs ? logs.from : "review_logs rl"}
        WHERE rl.reviewed_at >= seg.lo AND rl.reviewed_at < seg.hi AND substr(rl.reviewed_at, -1) = 'Z'${logs ? ` AND ${logs.inDecks}` : ""}
      ) AS sums
      FROM seg`;
    const rows = await this.db.querySql<{ i: number; sums: string }>(sql, params, { asObject: true });
    return rows.map(({ i, sums }) => windowPart(segments[i], (JSON.parse(sums) as (number | null)[]).map((value) => value ?? 0)));
  }

  /** Sums of `columns` over each span's reviews in scope: the kept quarter hours where whole, the logs at the ends. */
  private async sumSpans(spans: ReviewSpan[], columns: readonly string[], scope: QuarterHourScope): Promise<number[][]> {
    const totals = spans.map(() => columns.map(() => 0));
    const add = (span: number, sums: string | null, sign: 1 | -1) => {
      if (!sums) return;
      (JSON.parse(sums) as (number | null)[]).forEach((value, k) => (totals[span][k] += sign * (value ?? 0)));
    };
    const { quarters, logs } = spanPieces(spans);
    const parts = quarterHourContributions("rl");
    const sums = columns.map((column) => `SUM(${parts[column]})`).join(", ");
    if (quarters.length > 0) {
      const ranges = quarters.map((piece, i) => `(${i}, '${piece.lo}', '${piece.hi}')`).join(", ");
      const rows = await this.db.querySql<{ i: number; sums: string | null }>(quarterHourRangesSQL(ranges, columns), [], { asObject: true });
      for (const row of rows) add(quarters[row.i].span, row.sums, 1);
    }
    if (logs.length > 0) {
      const ranges = logs.map((piece, i) => `(${i}, '${piece.lo}', ${piece.loIn ? 1 : 0}, '${piece.hi}', ${piece.hiIn ? 1 : 0})`).join(", ");
      const rows = await this.db.querySql<{ i: number; sums: string | null }>(
        `WITH piece(i, lo, lo_in, hi, hi_in) AS (VALUES ${ranges})
        SELECT piece.i AS i, (
          SELECT json_array(${sums}) FROM review_logs rl
          WHERE rl.reviewed_at >= piece.lo AND rl.reviewed_at <= piece.hi
            AND (piece.lo_in OR rl.reviewed_at > piece.lo) AND (piece.hi_in OR rl.reviewed_at < piece.hi)${scope.inScope ? ` AND ${scope.inScope}` : ""}
        ) AS sums
        FROM piece`,
        scope.inScope ? scope.params : [],
        { asObject: true }
      );
      for (const row of rows) add(logs[row.i].span, row.sums, 1);
    }
    if (scope.outside && quarters.length > 0) {
      // The quarter hours count every review; take away those of cards outside the scope, by quarter hour.
      const rows = await this.db.querySql<{ q: string; sums: string }>(
        `SELECT ${quarterHourKeySQL("rl")} AS q, json_array(${sums}) AS sums
        FROM review_logs rl WHERE rl.flashcard_id IN (${scope.outside}) GROUP BY q`,
        scope.params,
        { asObject: true }
      );
      const sorted = [...quarters].sort((a, b) => (a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : 0));
      for (const row of rows) {
        let lo = 0;
        let hi = sorted.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (sorted[mid].lo <= row.q) lo = mid;
          else hi = mid - 1;
        }
        const piece = sorted[lo];
        if (piece.lo <= row.q && row.q < piece.hi) add(piece.span, row.sums, -1);
      }
    }
    return totals;
  }

  /**
   * How the kept quarter hours serve a read of `deckIds`' reviews (none: every review, or with `existing` every card's
   * still here); null when they aren't current, or the reviews to take away are over a quarter of them all.
   */
  private async quarterHourScope(scope: StatisticsScope, existing: boolean): Promise<QuarterHourScope | null> {
    const scoped = await this.scopeOf(scope);
    try {
      const entries = await this.db.querySql<SchemaEntry>(REVIEW_QUARTER_HOURS_STATE_SQL, [], { asObject: true });
      if (reviewQuarterHoursState(entries) !== "current") return null;
      const [unplaced] = await this.db.querySql<{ n: number }>(REVIEW_QUARTER_HOURS_UNPLACED_SQL, [], { asObject: true });
      if ((unplaced?.n ?? 0) > 0) return null;
      if (scoped.all && !existing) return { inScope: "", params: [], outside: null };
      if (!(await this.keptTotalsCurrent())) return null;
      const inDecks = scoped.all ? "" : ` AND ${scoped.on("f")}`;
      const left = `NOT EXISTS (SELECT 1 FROM flashcards f WHERE f.id = t.flashcard_id${inDecks})`;
      const [share] = await this.db.querySql<{ outside: number; total: number }>(
        `SELECT COALESCE(SUM(CASE WHEN ${left} THEN t.reviews ELSE 0 END), 0) AS outside, COALESCE(SUM(t.reviews), 0) AS total
        FROM review_totals t`,
        scoped.params,
        { asObject: true }
      );
      const outside = share?.outside ?? 0;
      if (outside * SCAN_SHARE_DENOMINATOR > (share?.total ?? 0)) return null;
      const cards = scoped.all ? "SELECT id FROM flashcards" : `SELECT id FROM flashcards WHERE ${scoped.on("")}`;
      return {
        inScope: `+rl.flashcard_id IN (${cards})`,
        params: scoped.params,
        outside: outside > 0 ? `SELECT t.flashcard_id FROM review_totals t WHERE ${left}` : null,
      };
    } catch (error) {
      this.logger.debug("[StatisticsService] Kept quarter hours unreadable; reading the logs instead:", error);
      return null;
    }
  }

  private async readGroupedWindows(
    starts: WindowStarts,
    from: Date,
    now: Date,
    logs: ReviewLogSource | null,
    scopeParams: SqlJsValue[],
    where: string
  ): Promise<WindowPart[]> {
    const day = reviewDayKey("rl.reviewed_at", from, now);
    const iso = (at: number) => new Date(at).toISOString();
    const sql = `
      SELECT ${day} AS day_key, rl.rating, rl.rating_label,
        rl.reviewed_at >= ? AS in_daily,
        (rl.reviewed_at >= ? AND rl.reviewed_at <= ?) AS in_period,
        rl.reviewed_at >= ? AS in_rating,
        rl.reviewed_at >= ? AS in_activity,
        COUNT(*) AS reviews,
        SUM(rl.time_elapsed_ms) AS total_time_ms,
        COUNT(CASE WHEN rl.time_elapsed_ms > 0 THEN 1 END) AS paced,
        SUM(CASE WHEN rl.time_elapsed_ms > 0 THEN rl.time_elapsed_ms END) AS paced_ms,
        SUM(CASE WHEN rl.old_repetitions = 0 THEN 1 ELSE 0 END) AS new_cards,
        SUM(CASE WHEN rl.old_repetitions > 0 AND rl.old_repetitions < 3 THEN 1 ELSE 0 END) AS learning_cards,
        SUM(CASE WHEN rl.old_repetitions >= 3 THEN 1 ELSE 0 END) AS review_cards
      FROM ${logs ? logs.from : "review_logs rl"}
      WHERE ${logs ? `${logs.inDecks} AND ` : ""}${where}
      GROUP BY day_key, rl.rating, rl.rating_label, in_daily, in_period, in_rating, in_activity`;
    const params = [iso(starts.daily), iso(starts.periodStart), iso(starts.periodEnd), iso(starts.rating), iso(starts.activity), ...scopeParams];
    const rows = await this.db.querySql<ReviewWindowRow>(sql, params, { asObject: true });
    return rows.map((row) => {
      const ratings: [number, number, number, number] = [0, 0, 0, 0];
      if (row.rating >= 1 && row.rating <= 4) ratings[row.rating - 1] = row.reviews;
      const labels = { again: 0, hard: 0, good: 0, easy: 0 };
      if (row.rating_label in labels) labels[row.rating_label as keyof RatingCounts] = row.reviews;
      return {
        day: localDayOfKey(row.day_key),
        daily: !!row.in_daily,
        period: !!row.in_period,
        rating: !!row.in_rating,
        activity: !!row.in_activity,
        reviews: row.reviews,
        timeMs: row.total_time_ms || 0,
        paced: row.paced,
        pacedMs: row.paced_ms || 0,
        newCards: row.new_cards,
        learningCards: row.learning_cards,
        reviewCards: row.review_cards,
        ratings,
        labels,
      };
    });
  }

  /**
   * Get detailed daily review statistics
   */
  private async getReviewsByDateDetailed(
    days: number,
    scope: StatisticsScope = [],
    now: Date = new Date()
  ): Promise<Map<string, DailyDetail>> {
    const scoped = await this.scopeOf(scope);
    const startDate = daysBefore(now, days);
    const day = reviewDayKey("rl.reviewed_at", startDate, now);
    const columns = `
          ${day} as day_key,
          COUNT(*) as reviews,
          SUM(rl.time_elapsed_ms) as total_time_ms,
          SUM(CASE WHEN rl.old_repetitions = 0 THEN 1 ELSE 0 END) as new_cards,
          SUM(CASE WHEN rl.old_repetitions > 0 AND rl.old_repetitions < 3 THEN 1 ELSE 0 END) as learning_cards,
          SUM(CASE WHEN rl.old_repetitions >= 3 THEN 1 ELSE 0 END) as review_cards,
          SUM(CASE WHEN rl.rating >= 3 THEN 1 ELSE 0 END) as correct`;

    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT ${columns}
        FROM review_logs rl
        WHERE rl.reviewed_at >= ?
        GROUP BY day_key
      `;
      params = [startDate.toISOString()];
    } else {
      const logs = await this.logsOf(scoped);
      sql = `
        SELECT ${columns}
        FROM ${logs.from}
        WHERE ${logs.inDecks} AND rl.reviewed_at >= ?
        GROUP BY day_key
      `;
      params = [...scoped.params, startDate.toISOString()];
    }

    const results = await this.db.querySql<DailyStatsRow>(sql, params, {
      asObject: true,
    });
    return dailyDetails(
      foldDays(results, (row) => localDayOfKey(row.day_key), (sum: DailyStatsSum | undefined, row) => addDaily(sum, row, row.correct || 0))
    );
  }

  /**
   * Get answer button statistics for a time period
   */
  private async getAnswerButtonStatsForPeriod(
    startDate: string,
    endDate: string,
    scope: StatisticsScope = []
  ): Promise<{ again: number; hard: number; good: number; easy: number }> {
    const scoped = await this.scopeOf(scope);
    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT rl.rating_label, COUNT(*) as count
        FROM review_logs rl
        WHERE rl.reviewed_at >= ? AND rl.reviewed_at <= ?
        GROUP BY rl.rating_label
      `;
      params = [startDate, endDate];
    } else {
      const logs = await this.logsOf(scoped);
      sql = `
        SELECT rl.rating_label, COUNT(*) as count
        FROM ${logs.from}
        WHERE rl.reviewed_at >= ? AND rl.reviewed_at <= ? AND ${logs.inDecks}
        GROUP BY rl.rating_label
      `;
      params = [startDate, endDate, ...scoped.params];
    }

    const results = await this.db.querySql<AnswerButtonStatsRow>(sql, params, {
      asObject: true,
    });
    const answerButtons = { again: 0, hard: 0, good: 0, easy: 0 };

    results.forEach((row) => {
      if (row.rating_label === "again") answerButtons.again = row.count || 0;
      else if (row.rating_label === "hard") answerButtons.hard = row.count || 0;
      else if (row.rating_label === "good") answerButtons.good = row.count || 0;
      else if (row.rating_label === "easy") answerButtons.easy = row.count || 0;
    });

    return answerButtons;
  }

  /** The overview's pace and due forecast alone, without reading every review log. */
  async getPaceAndForecast(
    scope: StatisticsScope = [],
    now: Date = new Date()
  ): Promise<Pick<Statistics, "averagePace" | "forecast">> {
    const scoped = await this.scopeOf(scope);
    const start = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const pace = await this.getPaceStatsForPeriod(start, now.toISOString(), scoped);
    const forecast = await this.getForecastDueCards(30, scoped, now);
    return { averagePace: pace.averagePace, forecast };
  }

  /**
   * Get pace statistics (average time per review, total time)
   */
  private async getPaceStatsForPeriod(
    startDate: string,
    endDate: string,
    scope: StatisticsScope = []
  ): Promise<{ averagePace: number; totalTime: number }> {
    const scoped = await this.scopeOf(scope);
    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT
          AVG(rl.time_elapsed_ms / 1000.0) as avg_pace,
          SUM(rl.time_elapsed_ms / 1000.0) as total_time
        FROM review_logs rl
        WHERE rl.reviewed_at >= ? AND rl.reviewed_at <= ?
          AND rl.time_elapsed_ms IS NOT NULL
          AND rl.time_elapsed_ms > 0
      `;
      params = [startDate, endDate];
    } else {
      const logs = await this.logsOf(scoped);
      sql = `
        SELECT
          AVG(rl.time_elapsed_ms / 1000.0) as avg_pace,
          SUM(rl.time_elapsed_ms / 1000.0) as total_time
        FROM ${logs.from}
        WHERE rl.reviewed_at >= ? AND rl.reviewed_at <= ?
          AND rl.time_elapsed_ms IS NOT NULL
          AND rl.time_elapsed_ms > 0
          AND ${logs.inDecks}
      `;
      params = [startDate, endDate, ...scoped.params];
    }

    const results = await this.db.querySql<PaceStatsRow>(sql, params, {
      asObject: true,
    });
    const firstRow = results[0];
    return {
      averagePace: firstRow?.avg_pace || 0,
      totalTime: firstRow?.total_time || 0,
    };
  }

  /**
   * Get forecast of due cards for upcoming days
   */
  private async getForecastDueCards(
    days: number,
    scope: StatisticsScope = [],
    now: Date = new Date()
  ): Promise<ForecastData[]> {
    const scoped = await this.scopeOf(scope);
    const { late, days: forecast } = await this.getDueForecast(scoped, days, now);
    // Overdue cards are due today.
    if (late > 0) {
      const todayStr = toLocalDateString(studyDayStart(now, this.settings.review.nextDayStartsAt));
      const today = forecast.find((f) => f.date === todayStr);
      if (today) {
        today.dueCount += late;
        today.count += late;
      } else {
        forecast.unshift({ date: todayStr, dueCount: late, count: late });
      }
    }
    return forecast;
  }

  /** Review cards already late, and those coming due on each of `days` study days from today, keyed by study day. */
  async getDueForecast(scope: StatisticsScope, days: number, now: Date = new Date()): Promise<DueForecast> {
    const scoped = await this.scopeOf(scope);
    // Days are study days: before the rollover hour a card is due "yesterday".
    const rollover = this.settings.review.nextDayStartsAt;
    const todayStart = studyDayStart(now, rollover);
    // The study day `days` on, not days x 24h, which ends an hour off when the clocks change.
    const forecastEnd = addCalendarDays(todayStart, days);
    const dayOf = getStudyDaySQL("due_date", rollover);

    // A forecast counts only what will be served: review cards neither suspended
    // nor buried, the same cards the deck list counts.
    const SCHEDULABLE = `state = 'review'
        AND suspended_at IS NULL
        AND (buried_until IS NULL OR buried_until <= ?)`;
    const inDecks = scoped.all ? "" : ` AND ${scoped.on("")}`;
    const nowIso = now.toISOString();

    const sql = `
      SELECT ${dayOf} as date, COUNT(*) as due_count
      FROM flashcards
      WHERE due_date >= ? AND due_date <= ? AND ${SCHEDULABLE}${inDecks}
      GROUP BY ${dayOf}
      ORDER BY ${dayOf}
    `;
    const overdueSql = `SELECT COUNT(*) as count FROM flashcards WHERE due_date < ? AND ${SCHEDULABLE}${inDecks}`;

    const [results, overdueResults] = await Promise.all([
      this.db.querySql<ForecastRow>(sql, [todayStart.toISOString(), forecastEnd.toISOString(), nowIso, ...scoped.params], {
        asObject: true,
      }),
      this.db.querySql<CountResult>(overdueSql, [todayStart.toISOString(), nowIso, ...scoped.params], { asObject: true }),
    ]);

    return {
      late: overdueResults[0]?.count || 0,
      days: results.map((row) => ({ date: row.date, dueCount: row.due_count || 0, count: row.due_count || 0 })),
    };
  }

  /** Cards at each level now: the reviewed ones from the knowledge walk's present, plus the new ones. */
  async getLevelsNow(scope: StatisticsScope, now: Date = new Date()): Promise<Record<MaturityLevel, number>> {
    const scoped = await this.scopeOf(scope);
    const [point] = await this.getKnowledgeOverTime(scoped, { start: now, end: now }, now);
    const { new: fresh } = await this.getCardCountsByMaturity(scoped);
    return { new: fresh, ...emptyHeld(), ...point?.levels };
  }

  /** The local year of the scope's first review, or null without one; one index probe a card. */
  async getFirstReviewYear(scope: StatisticsScope): Promise<number | null> {
    const scoped = await this.scopeOf(scope);
    const [row] = await this.db.querySql<{ at: string | null }>(
      `SELECT MIN(first) AS at FROM (
        SELECT (SELECT r.reviewed_at FROM review_logs r WHERE r.flashcard_id = f.id ORDER BY r.reviewed_at LIMIT 1) AS first
        FROM flashcards f WHERE ${scoped.on("f")}
      )`,
      scoped.params,
      { asObject: true }
    );
    return row?.at ? new Date(row.at).getFullYear() : null;
  }

  /** Due review cards and new cards open now in the scope, neither suspended nor buried, with no daily limit applied. */
  async getOpenCards(scope: StatisticsScope, now: Date = new Date()): Promise<{ due: number; fresh: number }> {
    const scoped = await this.scopeOf(scope);
    const nowIso = now.toISOString();
    const [row] = await this.db.querySql<{ due: number | null; fresh: number | null }>(
      `SELECT SUM(CASE WHEN state = 'review' THEN 1 ELSE 0 END) AS due, SUM(CASE WHEN state = 'new' THEN 1 ELSE 0 END) AS fresh
      FROM flashcards
      WHERE due_date <= ? AND suspended_at IS NULL AND (buried_until IS NULL OR buried_until <= ?) AND ${scoped.on("")}`,
      [nowIso, nowIso, ...scoped.params],
      { asObject: true }
    );
    return { due: row?.due ?? 0, fresh: row?.fresh ?? 0 };
  }

  /** The tree the statistics picker browses, grouped as in the Decks panel, with each scope's card count. */
  async getScopeTree(): Promise<ScopeNode> {
    const decks = await this.db.getAllDecks();
    const counts = await this.db.querySql<{ deck_id: string; n: number }>(
      "SELECT deck_id, COUNT(*) AS n FROM flashcards GROUP BY deck_id",
      [],
      { asObject: true }
    );
    const installed = decks.some((deck) => isDirectoryDeckPath(deck.filepath)) ? await this.db.listDirectoryDecks() : [];
    const customDecks = [];
    for (const custom of await this.db.getAllCustomDecks()) {
      const scoped = await this.scopeOf({ customDeckId: custom.id });
      const [row] = await this.db.querySql<{ n: number }>(`SELECT COUNT(*) AS n FROM flashcards WHERE ${scoped.on("")}`, scoped.params, {
        asObject: true,
      });
      customDecks.push({ id: custom.id, name: custom.name, cards: row?.n ?? 0 });
    }
    return buildScopeTree({
      decks,
      cardCounts: new Map(counts.map((row) => [row.deck_id, row.n])),
      tagScope: tagScopeFromSettings(this.settings.parsing),
      directoryTitles: new Map(installed.map((record) => [directoryRecordRef(record), directoryPackageLabel(record)])),
      customDecks,
    });
  }

  /**
   * Get review count by date for heatmap - uses database aggregation
   */
  async getReviewCountsByDate(
    days: number,
    scope: StatisticsScope = [],
    now: Date = new Date()
  ): Promise<Map<string, number>> {
    const scoped = await this.scopeOf(scope);
    const startDate = daysBefore(now, days);
    // days <= 0 means all time, so the heatmap can reach older (e.g. migrated) reviews.
    const allTime = days <= 0;

    let sql: string;
    let params: SqlJsValue[];

    // All time reaches back further than the key's offsets need to; older reviews go through 'localtime'.
    const day = reviewDayKey("rl.reviewed_at", allTime ? new Date(now.getTime() - ALL_TIME_DAY_KEYS_MS) : startDate, now);

    if (scoped.all) {
      sql = `
        SELECT ${day} as day_key, COUNT(*) as count
        FROM review_logs rl
        ${allTime ? "" : "WHERE rl.reviewed_at >= ?"}
        GROUP BY day_key
      `;
      params = allTime ? [] : [startDate.toISOString()];
    } else {
      const logs = await this.logsOf(scoped);
      sql = `
        SELECT ${day} as day_key, COUNT(*) as count
        FROM ${logs.from}
        WHERE ${logs.inDecks}${allTime ? "" : " AND rl.reviewed_at >= ?"}
        GROUP BY day_key
      `;
      params = allTime ? [...scoped.params] : [...scoped.params, startDate.toISOString()];
    }

    const results = await this.db.querySql(sql, params);
    const counts = foldDays(
      results,
      (row: SqlJsValue[]) => localDayOfKey(row[0] as string | null),
      (sum: number | undefined, row: SqlJsValue[]) => (sum ?? 0) + (row[1] as number)
    );

    return counts;
  }

  /**
   * Get card counts by maturity type - database aggregation
   */
  async getCardCountsByMaturity(scope: StatisticsScope = []): Promise<{
    new: number;
    young: number;
    mature: number;
  }> {
    const scoped = await this.scopeOf(scope);
    const MATURITY_THRESHOLD = MATURE_STABILITY_DAYS;

    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT
          state,
          CASE
            WHEN state = 'new' THEN 'new'
            WHEN stability < ? THEN 'young'
            ELSE 'mature'
          END as maturity_type,
          COUNT(*) as count
        FROM flashcards
        GROUP BY maturity_type
      `;
      params = [MATURITY_THRESHOLD];
    } else {
      sql = `
        SELECT
          state,
          CASE
            WHEN state = 'new' THEN 'new'
            WHEN stability < ? THEN 'young'
            ELSE 'mature'
          END as maturity_type,
          COUNT(*) as count
        FROM flashcards
        WHERE ${scoped.on("")}
        GROUP BY maturity_type
      `;
      params = [MATURITY_THRESHOLD, ...scoped.params];
    }

    const results = await this.db.querySql(sql, params);
    const counts = { new: 0, young: 0, mature: 0 };

    results.forEach((row: SqlJsValue[]) => {
      const maturityType = row[1] as string;
      const count = row[2] as number;
      if (maturityType === "new") counts.new = count;
      else if (maturityType === "young") counts.young = count;
      else if (maturityType === "mature") counts.mature = count;
    });

    return counts;
  }

  /**
   * Get reviews grouped by date and rating - database aggregation
   */
  async getReviewsByDateAndRating(
    days: number,
    scope: StatisticsScope = [],
    now: Date = new Date()
  ): Promise<Map<string, RatingCounts>> {
    const scoped = await this.scopeOf(scope);
    const startDate = daysBefore(now, days);

    let sql: string;
    let params: SqlJsValue[];

    const day = reviewDayKey("rl.reviewed_at", startDate, now);

    if (scoped.all) {
      sql = `
        SELECT
          ${day} as day_key,
          rl.rating,
          COUNT(*) as count
        FROM review_logs rl
        WHERE rl.reviewed_at >= ?
        GROUP BY day_key, rl.rating
      `;
      params = [startDate.toISOString()];
    } else {
      const logs = await this.logsOf(scoped);
      sql = `
        SELECT
          ${day} as day_key,
          rl.rating,
          COUNT(*) as count
        FROM ${logs.from}
        WHERE ${logs.inDecks} AND rl.reviewed_at >= ?
        GROUP BY day_key, rl.rating
      `;
      params = [...scoped.params, startDate.toISOString()];
    }

    const results = await this.db.querySql(sql, params);
    const dateGroups = foldDays(
      results,
      (row: SqlJsValue[]) => localDayOfKey(row[0] as string | null),
      (group: RatingCounts | undefined, row: SqlJsValue[]) => {
        const sum = group ?? { again: 0, hard: 0, good: 0, easy: 0 };
        const rating = RATING_KEYS[(row[1] as number) - 1];
        if (rating) sum[rating] += row[2] as number;
        return sum;
      }
    );

    return dateGroups;
  }

  /**
   * Get reviews grouped by hour of day - database aggregation
   */
  async getReviewsByHour(scope: StatisticsScope = []): Promise<Map<number, number>> {
    const scoped = await this.scopeOf(scope);
    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT
          ${getLocalHourSQL("reviewed_at")} as hour,
          COUNT(*) as count
        FROM review_logs
        GROUP BY hour
      `;
      params = [];
    } else {
      const logs = await this.logsOf(scoped);
      sql = `
        SELECT
          ${getLocalHourSQL("rl.reviewed_at")} as hour,
          COUNT(*) as count
        FROM ${logs.from}
        WHERE ${logs.inDecks}
        GROUP BY hour
      `;
      params = [...scoped.params];
    }

    const results = await this.db.querySql(sql, params);
    const hourCounts = new Map<number, number>();

    results.forEach((row: SqlJsValue[]) => {
      const hour = row[0] as number;
      const count = row[1] as number;
      hourCounts.set(hour, count);
    });

    return hourCounts;
  }

  /**
   * Get success rates by hour - database aggregation
   * Returns percentage of reviews with rating >= 3 (Good/Easy) for each hour
   */
  async getSuccessRatesByHour(
    scope: StatisticsScope = []
  ): Promise<Map<number, number>> {
    const scoped = await this.scopeOf(scope);
    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT
          ${getLocalHourSQL("reviewed_at")} as hour,
          COUNT(*) as total,
          SUM(CASE WHEN rating >= 3 THEN 1 ELSE 0 END) as passed
        FROM review_logs
        GROUP BY hour
      `;
      params = [];
    } else {
      const logs = await this.logsOf(scoped);
      sql = `
        SELECT
          ${getLocalHourSQL("rl.reviewed_at")} as hour,
          COUNT(*) as total,
          SUM(CASE WHEN rl.rating >= 3 THEN 1 ELSE 0 END) as passed
        FROM ${logs.from}
        WHERE ${logs.inDecks}
        GROUP BY hour
      `;
      params = [...scoped.params];
    }

    const results = await this.db.querySql(sql, params);
    const successRates = new Map<number, number>();

    results.forEach((row: SqlJsValue[]) => {
      const hour = row[0] as number;
      const total = row[1] as number;
      const passed = row[2] as number;
      const rate = total > 0 ? (passed / total) * 100 : 0;
      successRates.set(hour, rate);
    });

    return successRates;
  }

  /**
   * Get card stability distribution - database aggregation
   */
  async getStabilityDistribution(
    scope: StatisticsScope = []
  ): Promise<Map<string, number>> {
    const scoped = await this.scopeOf(scope);
    // Stability buckets matching chart expectations: "0-1d", "1-3d", "3-7d", "1-2w", "2-4w", "1-3m", "3-6m", "6m-1y", "1y+"
    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT
          CASE
            WHEN stability < 1 THEN '0-1d'
            WHEN stability < 3 THEN '1-3d'
            WHEN stability < 7 THEN '3-7d'
            WHEN stability < 14 THEN '1-2w'
            WHEN stability < 30 THEN '2-4w'
            WHEN stability < 90 THEN '1-3m'
            WHEN stability < 180 THEN '3-6m'
            WHEN stability < 365 THEN '6m-1y'
            ELSE '1y+'
          END as bucket,
          COUNT(*) as count
        FROM flashcards
        WHERE state = 'review'
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [];
    } else {
      sql = `
        SELECT
          CASE
            WHEN stability < 1 THEN '0-1d'
            WHEN stability < 3 THEN '1-3d'
            WHEN stability < 7 THEN '3-7d'
            WHEN stability < 14 THEN '1-2w'
            WHEN stability < 30 THEN '2-4w'
            WHEN stability < 90 THEN '1-3m'
            WHEN stability < 180 THEN '3-6m'
            WHEN stability < 365 THEN '6m-1y'
            ELSE '1y+'
          END as bucket,
          COUNT(*) as count
        FROM flashcards
        WHERE state = 'review' AND ${scoped.on("")}
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [...scoped.params];
    }

    const results = await this.db.querySql(sql, params);
    const distribution = new Map<string, number>();

    results.forEach((row: SqlJsValue[]) => {
      const bucket = row[0] as string;
      const count = row[1] as number;
      distribution.set(bucket, count);
    });

    return distribution;
  }

  /**
   * Get card difficulty distribution - database aggregation
   */
  async getDifficultyDistribution(
    scope: StatisticsScope = []
  ): Promise<Map<string, number>> {
    const scoped = await this.scopeOf(scope);
    // Difficulty buckets matching chart expectations: percentage ranges "0-10%", "10-20%", etc.
    // FSRS difficulty is 1-10 scale, convert to percentages
    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT
          CASE
            WHEN difficulty < 1 THEN '0-10%'
            WHEN difficulty < 2 THEN '10-20%'
            WHEN difficulty < 3 THEN '20-30%'
            WHEN difficulty < 4 THEN '30-40%'
            WHEN difficulty < 5 THEN '40-50%'
            WHEN difficulty < 6 THEN '50-60%'
            WHEN difficulty < 7 THEN '60-70%'
            WHEN difficulty < 8 THEN '70-80%'
            WHEN difficulty < 9 THEN '80-90%'
            ELSE '90-100%'
          END as bucket,
          COUNT(*) as count
        FROM flashcards
        WHERE state = 'review'
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [];
    } else {
      sql = `
        SELECT
          CASE
            WHEN difficulty < 1 THEN '0-10%'
            WHEN difficulty < 2 THEN '10-20%'
            WHEN difficulty < 3 THEN '20-30%'
            WHEN difficulty < 4 THEN '30-40%'
            WHEN difficulty < 5 THEN '40-50%'
            WHEN difficulty < 6 THEN '50-60%'
            WHEN difficulty < 7 THEN '60-70%'
            WHEN difficulty < 8 THEN '70-80%'
            WHEN difficulty < 9 THEN '80-90%'
            ELSE '90-100%'
          END as bucket,
          COUNT(*) as count
        FROM flashcards
        WHERE state = 'review' AND ${scoped.on("")}
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [...scoped.params];
    }

    const results = await this.db.querySql(sql, params);
    const distribution = new Map<string, number>();

    results.forEach((row: SqlJsValue[]) => {
      const bucket = row[0] as string;
      const count = row[1] as number;
      distribution.set(bucket, count);
    });

    return distribution;
  }

  /**
   * Get card interval distribution - database aggregation
   */
  async getIntervalDistribution(
    scope: StatisticsScope = []
  ): Promise<Map<string, number>> {
    const scoped = await this.scopeOf(scope);
    // Interval buckets matching chart expectations: "1d", "2-3d", "4-7d", "1-2w", "2-3w", "1-2m", "2-4m", "4-6m", "6m-1y", "1y+"
    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT
          CASE
            WHEN interval <= 1440 THEN '1d'
            WHEN interval <= 4320 THEN '2-3d'
            WHEN interval <= 10080 THEN '4-7d'
            WHEN interval <= 20160 THEN '1-2w'
            WHEN interval <= 30240 THEN '2-3w'
            WHEN interval <= 86400 THEN '1-2m'
            WHEN interval <= 172800 THEN '2-4m'
            WHEN interval <= 259200 THEN '4-6m'
            WHEN interval <= 525600 THEN '6m-1y'
            ELSE '1y+'
          END as bucket,
          COUNT(*) as count
        FROM flashcards
        WHERE state != 'new'
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [];
    } else {
      sql = `
        SELECT
          CASE
            WHEN interval <= 1440 THEN '1d'
            WHEN interval <= 4320 THEN '2-3d'
            WHEN interval <= 10080 THEN '4-7d'
            WHEN interval <= 20160 THEN '1-2w'
            WHEN interval <= 30240 THEN '2-3w'
            WHEN interval <= 86400 THEN '1-2m'
            WHEN interval <= 172800 THEN '2-4m'
            WHEN interval <= 259200 THEN '4-6m'
            WHEN interval <= 525600 THEN '6m-1y'
            ELSE '1y+'
          END as bucket,
          COUNT(*) as count
        FROM flashcards
        WHERE ${scoped.on("")}
          AND state != 'new'
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [...scoped.params];
    }

    const results = await this.db.querySql(sql, params);
    const distribution = new Map<string, number>();

    results.forEach((row: SqlJsValue[]) => {
      const bucket = row[0] as string;
      const count = row[1] as number;
      distribution.set(bucket, count);
    });

    return distribution;
  }

  /**
   * Get cards added by date - database aggregation
   */
  async getCardsAddedByDate(
    days: number,
    scope: StatisticsScope = []
  ): Promise<Map<string, number>> {
    const scoped = await this.scopeOf(scope);
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    let sql: string;
    let params: SqlJsValue[];

    if (scoped.all) {
      sql = `
        SELECT
          ${getLocalDateSQL("created")} as date,
          COUNT(*) as count
        FROM flashcards
        WHERE created >= ?
        GROUP BY ${getLocalDateSQL("created")}
      `;
      params = [startDate.toISOString()];
    } else {
      sql = `
        SELECT
          ${getLocalDateSQL("created")} as date,
          COUNT(*) as count
        FROM flashcards
        WHERE ${scoped.on("")} AND created >= ?
        GROUP BY ${getLocalDateSQL("created")}
      `;
      params = [...scoped.params, startDate.toISOString()];
    }

    const results = await this.db.querySql(sql, params);
    const counts = new Map<string, number>();

    results.forEach((row: SqlJsValue[]) => {
      const date = row[0] as string;
      const count = row[1] as number;
      counts.set(date, count);
    });

    return counts;
  }

  /**
   * Get true retention statistics - database aggregation
   */
  async getTrueRetentionStats(scope: StatisticsScope = []): Promise<TrueRetentionStats> {
    const scoped = await this.scopeOf(scope);
    const key = scoped.key;
    const made = this.passForRetention;
    this.passForRetention = null;
    const pass = made && made.key === key && Date.now() - made.at < PASS_REUSE_MS ? made.pass : this.readReviewPass(scoped);
    return (await pass).retention;
  }

  /** Every review's count and time, summed in SQL; no deck ids means every log, as getAllReviewLogs. */
  private async getReviewTotals(
    scope: StatisticsScope
  ): Promise<{ totalReviews: number; totalTimeMs: number }> {
    const scoped = await this.scopeOf(scope);
    // Totals and true retention share one pass over the review logs; the retention call that follows takes it.
    const pass = this.readReviewPass(scoped);
    this.passForRetention = { key: scoped.key, at: Date.now(), pass };
    const { totalReviews, totalTimeMs } = await pass;
    return { totalReviews, totalTimeMs };
  }

  private async readReviewPass(scope: StatisticsScope): Promise<ReviewPass> {
    const scoped = await this.scopeOf(scope);
    const row = (await this.readKeptTotals(scoped)) ?? (await this.sumReviewLogs(scoped));
    return { totalReviews: row?.reviews ?? 0, totalTimeMs: row?.time_ms ?? 0, retention: retentionOf(row) };
  }

  /** Retention, first studies and the retention target over a stretch of days; no start reaches back to the first review. */
  async getPeriodSummary(
    scope: StatisticsScope,
    range: { start: Date | null; end: Date },
    now: Date = new Date()
  ): Promise<PeriodSummary> {
    const scoped = await this.scopeOf(scope);
    const studied = await this.studiedCardsByDeck(scoped);
    const target = await this.retentionTarget(studied);
    // All time up to now: the kept totals answer without reading every review.
    if (range.start === null && range.end.getTime() >= now.getTime()) {
      const pass = await this.readReviewPass(scoped);
      const learned = [...studied.values()].reduce((sum, n) => sum + n, 0);
      return { retention: pass.retention, learned, target };
    }
    const logs = scoped.all ? null : await this.logsOf(scoped);
    const where = [range.start ? "rl.reviewed_at >= ?" : "", "rl.reviewed_at <= ?", logs ? logs.inDecks : ""];
    const sql = `SELECT ${reviewTotalsSelect("rl")},
        COALESCE(SUM(CASE WHEN rl.old_state = 'new' THEN 1 ELSE 0 END), 0) AS learned
      FROM ${logs ? logs.from : "review_logs rl"} WHERE ${where.filter((part) => part !== "").join(" AND ")}`;
    const params = [...(range.start ? [range.start.toISOString()] : []), range.end.toISOString(), ...scoped.params];
    const [row] = await this.db.querySql<PeriodPassRow>(sql, params, { asObject: true });
    return { retention: retentionOf(row), learned: row?.learned ?? 0, target };
  }

  /** Each studied card's chance of recall at `now`, on the model its deck schedules with. */
  async getRecallToday(scope: StatisticsScope, now: Date = new Date()): Promise<RecallToday> {
    const scoped = await this.scopeOf(scope);
    const rows = await this.db.querySql<MemoryCardRow>(
      `SELECT id, deck_id, stability, difficulty, last_reviewed FROM flashcards
      WHERE state != 'new' AND suspended_at IS NULL AND ${scoped.on("")}`,
      scoped.params,
      { asObject: true }
    );
    const out: RecallToday = { cards: 0, expected: 0, bands: new Array<number>(RECALL_BANDS.length + 1).fill(0) };
    const byDeck = new Map<string, MemoryCardRow[]>();
    for (const row of rows) {
      const deck = byDeck.get(row.deck_id);
      if (deck) deck.push(row);
      else byDeck.set(row.deck_id, [row]);
    }
    const profiles = new Map((await this.db.getAllDecksWithProfiles()).map((deck) => [deck.id, deck.profile]));
    const models = this.deckModels();
    const at = now.getTime();
    const add = (recall: number) => {
      out.cards++;
      out.expected += recall;
      out.bands[bandOf(recall, RECALL_BANDS)]++;
    };
    let counted = 0;
    for (const [deckId, deckRows] of byDeck) {
      const profile = profiles.get(deckId) ?? DEFAULT_DECK_PROFILE;
      const { model, weights } = await models.of(profile);
      const histories = model === "fsrs-7" ? await models.histories() : null;
      const fsrs6 = model === "fsrs-6" ? this.trainedFsrs6(profile, weights) : null;
      for (const row of deckRows) {
        if (++counted % RECALL_YIELD_EVERY === 0) await yieldToUI();
        if (histories) {
          const memory = fsrs7MemoryOfRow(row, histories.get(row.id) ?? [], weights);
          if (memory) add(fsrs7Recall(memory.state, Math.max(0, (at - memory.lastReviewedAt) / DAY_MS), weights));
        } else if (fsrs6) {
          const last = row.last_reviewed ? new Date(row.last_reviewed).getTime() : NaN;
          if (row.stability > 0 && Number.isFinite(last)) add(fsrs6.forgettingCurve(Math.max(0, (at - last) / DAY_MS), row.stability));
        }
      }
    }
    return out;
  }

  /**
   * The recall chance FSRS-7 logged at each review a day or more after the card's last, against whether it was
   * remembered; no start reaches back to the first review. Imported history logs the deck's target, so it is left out.
   */
  async getPredictionCheck(scope: StatisticsScope, range: { start: Date | null; end: Date }): Promise<PredictionCheck> {
    const scoped = await this.scopeOf(scope);
    const logs = scoped.all ? null : await this.logsOf(scoped);
    const where = [
      range.start ? "rl.reviewed_at >= ?" : "",
      "rl.reviewed_at <= ?",
      "rl.old_state = 'review' AND rl.elapsed_days >= 1",
      "rl.retrievability > 0 AND rl.retrievability <= 1",
      "rl.id NOT GLOB 'log_anki_*' AND rl.id NOT GLOB 'log_migrate_*'",
      // Only FSRS-7 builds' logs: earlier ones can't be told from those that logged an older curve.
      "rl.fsrs_weights_version GLOB '*-v7'",
      logs ? logs.inDecks : "",
    ];
    // Chances rounded to 4 places for the log loss keep the rows few; the bands read them unrounded.
    const rows = await this.db.querySql<PredictionRow>(
      `SELECT ${bandSql("rl.retrievability", PREDICTION_BANDS)} AS band, rl.fsrs_weights_version AS version,
        ROUND(rl.retrievability, 4) AS chance, COUNT(*) AS reviews,
        SUM(CASE WHEN rl.rating > 1 THEN 1 ELSE 0 END) AS remembered, SUM(rl.retrievability) AS predicted
      FROM ${logs ? logs.from : "review_logs rl"} WHERE ${where.filter((part) => part !== "").join(" AND ")}
      GROUP BY band, version, chance`,
      [...(range.start ? [range.start.toISOString()] : []), range.end.toISOString(), ...scoped.params],
      { asObject: true }
    );
    const bands: PredictionBand[] = Array.from({ length: PREDICTION_BANDS.length + 1 }, () => ({ reviews: 0, remembered: 0 }));
    const versions = new Set<string>();
    let reviews = 0;
    let remembered = 0;
    let predicted = 0;
    let loss = 0;
    for (const row of rows) {
      const band = bands[row.band];
      if (!band) continue;
      band.reviews += row.reviews;
      band.remembered += row.remembered;
      reviews += row.reviews;
      remembered += row.remembered;
      predicted += row.predicted;
      versions.add(row.version);
      const chance = Math.min(Math.max(row.chance, LOG_LOSS_CLAMP), 1 - LOG_LOSS_CLAMP);
      loss -= row.remembered * Math.log(chance) + (row.reviews - row.remembered) * Math.log(1 - chance);
    }
    const models = [...versions].map(predictionModelOf);
    const [model] = models;
    const shared = model && models.every((m) => m?.fsrs === model.fsrs && m.trained === model.trained) ? model : null;
    return {
      reviews,
      expected: reviews > 0 ? predicted / reviews : 0,
      actual: reviews > 0 ? remembered / reviews : 0,
      bands,
      logLoss: reviews > 0 ? loss / reviews : null,
      model: shared,
    };
  }

  /** Review-state cards per deck. */
  private async studiedCardsByDeck(scope: StatisticsScope): Promise<Map<string, number>> {
    const scoped = await this.scopeOf(scope);
    const inDecks = scoped.all ? "" : ` AND ${scoped.on("")}`;
    const rows = await this.db.querySql<{ deck_id: string; n: number }>(
      `SELECT deck_id, COUNT(*) AS n FROM flashcards WHERE state = 'review'${inDecks} GROUP BY deck_id`,
      scoped.params,
      { asObject: true }
    );
    return new Map(rows.map((row) => [row.deck_id, row.n]));
  }

  private async retentionTarget(studied: Map<string, number>): Promise<number | null> {
    let cards = 0;
    let sum = 0;
    for (const deck of await this.db.getAllDecksWithProfiles()) {
      const n = studied.get(deck.id) ?? 0;
      cards += n;
      sum += n * deck.profile.fsrs.requestRetention;
    }
    return cards > 0 ? (sum / cards) * 100 : null;
  }

  /**
   * Reviewed cards at each level at moments from `start` to `end`; no start reaches back to the first review. Each
   * moment walks back from the cards' levels now through the level changes their reviews made since.
   */
  async getKnowledgeOverTime(
    scope: StatisticsScope,
    range: { start: Date | null; end: Date },
    now: Date = new Date()
  ): Promise<KnowledgePoint[]> {
    const scoped = await this.scopeOf(scope);
    const end = new Date(Math.min(range.end.getTime(), now.getTime()));
    const kept = await this.quarterHourScope(scoped, true);
    const logs = kept || scoped.all ? null : await this.logsOf(scoped);
    const from = logs ? logs.from : "review_logs rl";
    // Only the reviews of cards still here, whose levels now the walk starts from.
    const inDecks = kept ? kept.inScope : logs ? logs.inDecks : "rl.flashcard_id IN (SELECT id FROM flashcards)";
    let start = range.start;
    if (!start) {
      const [first] = await this.db.querySql<{ at: string }>(
        `SELECT rl.reviewed_at AS at FROM ${from} WHERE ${inDecks} ORDER BY rl.reviewed_at LIMIT 1`,
        scoped.params,
        { asObject: true }
      );
      start = first ? new Date(first.at) : end;
    }
    const points = knowledgePoints(start, end);
    const current = await this.heldLevels(scoped);
    // changes[i] is what the reviews after moment i - 1 up to moment i did; the last is after `end`.
    const changes = Array.from({ length: points.length + 1 }, () => emptyHeld());
    if (kept) {
      const spans = points.map((at, i) => ({ lo: at.toISOString(), loIn: false, hi: points[i + 1]?.toISOString() ?? null, hiIn: true }));
      const sums = await this.sumSpans(spans, HELD_COLUMNS, kept);
      sums.forEach((values, i) => HELD_LEVELS.forEach((level, k) => (changes[i + 1][level] += values[k])));
    } else {
      await this.readLevelChanges(points, from, inDecks, scoped.params, changes);
    }
    const later = emptyHeld();
    const out: KnowledgePoint[] = [];
    for (let i = points.length - 1; i >= 0; i--) {
      const levels = emptyHeld();
      for (const level of HELD_LEVELS) {
        later[level] += changes[i + 1][level];
        levels[level] = Math.max(0, current[level] - later[level]);
      }
      out.unshift({ at: points[i].toISOString(), levels });
    }
    return out;
  }

  /** The level changes between the moments, summed from the logs; each stretch through the reviewed_at index on its own. */
  private async readLevelChanges(
    points: Date[],
    from: string,
    inDecks: string,
    params: SqlJsValue[],
    changes: Record<HeldLevel, number>[]
  ): Promise<void> {
    const sums = HELD_LEVELS.flatMap((level) => [
      `SUM(CASE WHEN ${levelBandSql("rl.new_state", "rl.new_stability", level)} THEN 1 ELSE 0 END)`,
      `SUM(CASE WHEN ${levelBandSql("rl.old_state", "rl.old_stability", level)} THEN 1 ELSE 0 END)`,
    ]);
    const add = (i: number, json: string | null) => {
      const change = changes[i];
      if (!change || !json) return;
      const values = (JSON.parse(json) as (number | null)[]).map((value) => value ?? 0);
      HELD_LEVELS.forEach((level, k) => (change[level] += values[2 * k] - values[2 * k + 1]));
    };
    if (points.length > 1) {
      const stretches = points
        .slice(0, -1)
        .map((at, i) => `(${i + 1}, '${at.toISOString()}', '${points[i + 1].toISOString()}')`)
        .join(", ");
      const rows = await this.db.querySql<{ i: number; sums: string }>(
        `WITH stretch(i, lo, hi) AS (VALUES ${stretches})
        SELECT stretch.i AS i, (
          SELECT json_array(${sums.join(", ")})
          FROM ${from}
          WHERE rl.reviewed_at > stretch.lo AND rl.reviewed_at <= stretch.hi AND ${inDecks}
        ) AS sums
        FROM stretch`,
        params,
        { asObject: true }
      );
      for (const row of rows) add(row.i, row.sums);
    }
    // After the last moment, with no upper bound.
    const [after] = await this.db.querySql<{ sums: string }>(
      `SELECT json_array(${sums.join(", ")}) AS sums FROM ${from} WHERE rl.reviewed_at > ? AND ${inDecks}`,
      [points[points.length - 1].toISOString(), ...params],
      { asObject: true }
    );
    add(points.length, after?.sums ?? null);
  }

  /** Reviewed cards at each level now. */
  private async heldLevels(scope: StatisticsScope): Promise<Record<HeldLevel, number>> {
    const scoped = await this.scopeOf(scope);
    const inDecks = scoped.all ? "" : `WHERE ${scoped.on("")}`;
    const rows = await this.db.querySql<{ level: string; n: number }>(
      `SELECT ${levelSql("state", "stability")} AS level, COUNT(*) AS n FROM flashcards ${inDecks} GROUP BY level`,
      scoped.params,
      { asObject: true }
    );
    const levels = emptyHeld();
    for (const row of rows) if (isHeldLevel(row.level)) levels[row.level] = row.n;
    return levels;
  }

  /** Unsuspended leeches, one per note with its cards' lapses summed, most lapses first. */
  async getTroubleCards(scope: StatisticsScope, leechThreshold: number, limit = 3): Promise<TroubleCards> {
    const scoped = await this.scopeOf(scope);
    const inDecks = scoped.all ? "" : ` AND ${scoped.on("")}`;
    const rows = await this.db.querySql<TroubleRow>(
      `SELECT id, deck_id, front, back, lapses FROM flashcards WHERE lapses >= ? AND suspended_at IS NULL${inDecks}`,
      [leechThreshold, ...scoped.params],
      { asObject: true }
    );
    const key = (deckId: string, front: string, back: string) => `${deckId}\u0000${front}\u0000${back}`;
    const cards: TroubleCard[] = [];
    const notes = new Map<string, TroubleCard>();
    for (const row of rows) {
      if (isReverseCardId(row.id)) continue;
      const card = { id: row.id, deckId: row.deck_id, front: row.front, lapses: row.lapses };
      cards.push(card);
      if (!notes.has(key(row.deck_id, row.front, row.back))) notes.set(key(row.deck_id, row.front, row.back), card);
    }
    for (const row of rows) {
      if (!isReverseCardId(row.id)) continue;
      const note = notes.get(key(row.deck_id, row.back, row.front));
      if (note) note.lapses += row.lapses;
      else cards.push({ id: row.id, deckId: row.deck_id, front: row.front, lapses: row.lapses });
    }
    cards.sort((a, b) => b.lapses - a.lapses);
    return { total: cards.length, cards: cards.slice(0, limit) };
  }

  /** New cards each deck took on per day over the last `days` days. */
  async getNewCardPace(scope: StatisticsScope, days: number, now: Date = new Date()): Promise<Map<string, number>> {
    const scoped = await this.scopeOf(scope);
    const inDecks = scoped.all ? "" : ` AND ${scoped.on("f")}`;
    const rows = await this.db.querySql<{ deck_id: string; n: number }>(
      `SELECT f.deck_id AS deck_id, COUNT(*) AS n
      FROM review_logs rl JOIN flashcards f ON rl.flashcard_id = f.id
      WHERE rl.old_state = 'new' AND rl.reviewed_at >= ?${inDecks}
      GROUP BY f.deck_id`,
      [daysBefore(now, days).toISOString(), ...scoped.params],
      { asObject: true }
    );
    return new Map(rows.map((row) => [row.deck_id, row.n / days]));
  }

  /** The per-card totals the database keeps as reviews come and go; null where they aren't kept or are a later version's. */
  private async readKeptTotals(scope: StatisticsScope): Promise<ReviewPassRow | null> {
    const scoped = await this.scopeOf(scope);
    if (!(await this.keptTotalsCurrent())) return null;
    const [row] = await this.db.querySql<ReviewPassRow>(reviewTotalsReadSQL(scoped.all ? null : scoped.on("f")), scoped.params, { asObject: true });
    return row ?? null;
  }

  private async keptTotalsCurrent(): Promise<boolean> {
    try {
      const entries = await this.db.querySql<SchemaEntry>(REVIEW_TOTALS_STATE_SQL, [], { asObject: true });
      return reviewTotalsState(entries) === "current";
    } catch (error) {
      this.logger.debug("[StatisticsService] Kept review totals unreadable; summing the logs instead:", error);
      return false;
    }
  }

  private async sumReviewLogs(scope: StatisticsScope): Promise<ReviewPassRow | undefined> {
    const scoped = await this.scopeOf(scope);
    const logs = scoped.all ? null : await this.logsOf(scoped);
    const sql = `SELECT ${reviewTotalsSelect("rl")} FROM ${logs ? logs.from : "review_logs rl"}${logs ? ` WHERE ${logs.inDecks}` : ""}`;
    const [row] = await this.db.querySql<ReviewPassRow>(sql, scoped.params, { asObject: true });
    return row;
  }

  /**
   * Get today's statistics from daily stats
   */
  getTodayStats(statistics: Statistics | null, now: Date = new Date()): DailyStats | null {
    if (!statistics) return null;
    // Keyed like the rows, by local calendar day; a day without reviews is all zeros.
    const today = toLocalDateString(now);
    return (
      statistics.dailyStats?.find((day) => day.date === today) ?? {
        date: today,
        reviews: 0,
        timeSpent: 0,
        newCards: 0,
        learningCards: 0,
        reviewCards: 0,
        correctRate: 0,
      }
    );
  }

  /**
   * Get statistics for a specific timeframe (days back from today)
   */
  getTimeframeStats(
    statistics: Statistics | null,
    days: number,
    now: Date = new Date()
  ): TimeframeStats {
    if (!statistics?.dailyStats) {
      return {
        reviews: 0,
        timeSpent: 0,
        newCards: 0,
        learningCards: 0,
        reviewCards: 0,
        correctRate: 0,
      };
    }

    // `days` calendar days ending today, today included.
    const cutoffStr = toLocalDateString(addCalendarDays(now, -(days - 1)));

    const filteredStats = statistics.dailyStats.filter(
      (day) => day.date >= cutoffStr
    );

    if (filteredStats.length === 0) {
      return {
        reviews: 0,
        timeSpent: 0,
        newCards: 0,
        learningCards: 0,
        reviewCards: 0,
        correctRate: 0,
      };
    }

    return filteredStats.reduce(
      (acc, day) => ({
        reviews: acc.reviews + day.reviews,
        timeSpent: acc.timeSpent + day.timeSpent,
        newCards: acc.newCards + day.newCards,
        learningCards: 0, // No learning cards in pure FSRS
        reviewCards: acc.reviewCards + day.reviewCards,
        correctRate:
          acc.reviews + day.reviews > 0
            ? (acc.correctRate * acc.reviews + day.correctRate * day.reviews) /
              (acc.reviews + day.reviews)
            : 0,
      }),
      {
        reviews: 0,
        timeSpent: 0,
        newCards: 0,
        learningCards: 0,
        reviewCards: 0,
        correctRate: 0,
      }
    );
  }

  /**
   * Calculate average ease from answer buttons
   */
  calculateAverageEase(statistics: Statistics | null): number {
    if (!statistics?.answerButtons) return 0;
    const { again, hard, good, easy } = statistics.answerButtons;
    const total = again + hard + good + easy;
    if (total === 0) return 0;
    // Map buttons to values: Again=1, Hard=2, Good=3, Easy=4
    const weightedSum = again * 1 + hard * 2 + good * 3 + easy * 4;
    return weightedSum / total;
  }

  /**
   * Calculate average interval from intervals data
   *
   * NOTE: This method parses bucket labels from getIntervalDistribution() which returns
   * strings like "1d", "2-3d", "1-2w", "1-2m", "6m-1y", "1y+", etc.
   * For multi-value buckets (e.g., "2-3d"), we use the midpoint for averaging.
   */
  calculateAverageInterval(statistics: Statistics | null): number {
    if (!statistics?.intervals || statistics.intervals.length === 0) {
      return 0;
    }

    let totalInterval = 0;
    let totalCards = 0;

    statistics.intervals.forEach((interval) => {
      const intervalStr = interval.interval;
      let minutes = 0;

      // Parse bucket labels to extract midpoint values
      // Examples: "1d" -> 1 day, "2-3d" -> 2.5 days, "1-2m" -> 1.5 months
      if (intervalStr === "1y+") {
        minutes = 525600; // 1 year in minutes
      } else if (intervalStr.includes("-")) {
        // Range bucket like "2-3d", "1-2w", "1-2m", "6m-1y"
        const [start, endWithUnit] = intervalStr.split("-");
        const startNum = parseInt(start);
        const endNum = parseInt(endWithUnit);
        const unit = endWithUnit.slice(-1);

        const midpoint = (startNum + endNum) / 2;

        if (unit === "d") {
          minutes = midpoint * 1440;
        } else if (unit === "w") {
          minutes = midpoint * 10080; // weeks to minutes
        } else if (unit === "m") {
          minutes = midpoint * 43200; // months (30 days) to minutes
        } else if (unit === "y") {
          minutes = midpoint * 525600; // years to minutes
        }
      } else {
        // Single value bucket like "1d"
        const num = parseInt(intervalStr);
        const unit = intervalStr.slice(-1);

        if (unit === "h") {
          minutes = num * 60;
        } else if (unit === "d") {
          minutes = num * 1440;
        } else if (unit === "w") {
          minutes = num * 10080;
        } else if (unit === "m") {
          minutes = num * 43200; // months (30 days)
        } else if (unit === "y") {
          minutes = num * 525600;
        }
      }

      totalInterval += minutes * interval.count;
      totalCards += interval.count;
    });

    if (totalCards === 0) return 0;
    const avgMinutes = totalInterval / totalCards;
    return Math.round(avgMinutes / 1440); // Convert back to days
  }

  /** Cards due in today's study day, overdue ones included: the forecast's buckets are study days. */
  getDueToday(statistics: Statistics | null, now: Date = new Date()): number {
    if (!statistics?.forecast || statistics.forecast.length === 0) return 0;
    const today = studyDayKey(now, this.settings.review.nextDayStartsAt);
    return statistics.forecast.find((day) => day.date === today)?.dueCount ?? 0;
  }

  /** How many study days after today's a forecast day is: 0 for today, 1 for tomorrow. */
  forecastDayOffset(date: string, now: Date = new Date()): number {
    const today = studyDayStart(now, this.settings.review.nextDayStartsAt);
    const [year, month, day] = date.split("-").map(Number);
    // Local calendar dates, not a UTC parse; rounding absorbs 23- and 25-hour days.
    const from = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    return Math.round((new Date(year, month - 1, day).getTime() - from.getTime()) / 86400000);
  }

  /** Cards due in the study day after today's. */
  getDueTomorrow(statistics: Statistics | null, now: Date = new Date()): number {
    if (!statistics?.forecast || statistics.forecast.length === 0) return 0;
    const next = studyDayStart(now, this.settings.review.nextDayStartsAt);
    next.setDate(next.getDate() + 1);
    const tomorrow = toLocalDateString(next);
    return statistics.forecast.find((day) => day.date === tomorrow)?.dueCount ?? 0;
  }

  /**
   * Calculate maturity ratio (mature cards / total cards)
   */
  getMaturityRatio(statistics: Statistics | null): number {
    if (!statistics?.cardStats) return 0;
    const { new: newCards, review, mature } = statistics.cardStats;
    const total = newCards + (review || 0) + mature;
    if (total === 0) return 0;
    return (mature / total) * 100;
  }

  /**
   * Get total cards count
   */
  getTotalCards(statistics: Statistics | null): number {
    if (!statistics?.cardStats) return 0;
    const { new: newCards, review, mature } = statistics.cardStats;
    return newCards + (review || 0) + mature;
  }

  /**
   * Review load and backlog on each of `totalDays` study days from today's. Each deck is simulated on its own:
   * up to its daily capacity of due cards is reviewed, and the rest wait as backlog.
   */
  async simulateFutureDueLoad(
    deckIds: string[],
    totalDays: number,
    now: Date = new Date()
  ): Promise<BacklogForecastData[]> {
    if (!deckIds || deckIds.length === 0 || totalDays <= 0) return [];
    // Study days, as the forecast keys them: each day's start, then the window's end.
    const rollover = this.settings.review.nextDayStartsAt;
    const bounds = Array.from({ length: totalDays + 1 }, (_, i) => studyDayStartAfter(now, rollover, i).getTime());
    const start = new Date(bounds[0]);
    const out: BacklogForecastData[] = bounds.slice(0, -1).map((ms) => ({
      date: toLocalDateString(new Date(ms)),
      scheduledDue: 0,
      projectedBacklog: 0,
    }));

    let trained: Promise<number[] | undefined> | undefined;
    const trainedWeights = () => (trained ??= this.activeTrainedWeights());
    for (const deckId of new Set(deckIds)) {
      const cards = (await this.db.getFlashcardsByDeck(deckId)).filter((card) => isSchedulable(card, now));
      if (cards.length === 0) continue;
      const profile = (await this.db.getDeckWithProfile(deckId))?.profile ?? DEFAULT_DECK_PROFILE;
      const capacity = await this.computeCapacity(deckId, profile, start, 30);
      // Today's capacity is what is left after the review cards already studied today.
      const reviewedToday = await this.db.countReviewCardDays(
        deckId,
        start.toISOString(),
        now.toISOString(),
        rollover
      );
      const days = simulateDeckBacklog(
        cards,
        bounds,
        await this.schedulerFsrs(profile, rollover, trainedWeights),
        capacity,
        Math.max(0, capacity - reviewedToday)
      );
      days.forEach((day, i) => {
        out[i].scheduledDue += day.due;
        out[i].projectedBacklog += day.backlog;
      });
    }
    return out;
  }

  /**
   * `days` study days from today's, simulated at each deck's limits: new cards come at the deck's pace over the last
   * 30 days, never above its new-card limit, and every card is graded the way the logs grade.
   */
  async simulateStudy(scope: StatisticsScope, days: number, now: Date = new Date(), runs = 4): Promise<StudySimulation> {
    const scoped = await this.scopeOf(scope);
    const empty: StudySimulation = { days: [], secondsPerReview: null, totalCards: 0, newCards: 0 };
    if (scoped.all || days <= 0) return empty;
    const rollover = this.settings.review.nextDayStartsAt;
    const bounds = Array.from({ length: days + 1 }, (_, i) => studyDayStartAfter(now, rollover, i).getTime());
    const start = bounds[0];
    const rows = await this.db.querySql<SimulationCardRow>(
      `SELECT id, deck_id, state, stability, difficulty, last_reviewed, due_date FROM flashcards
      WHERE ${scoped.on("")} AND suspended_at IS NULL`,
      scoped.params,
      { asObject: true }
    );
    if (rows.length === 0) return empty;

    const byDeck = new Map<string, { rows: SimulationCardRow[]; newCards: number }>();
    for (const row of rows) {
      let deck = byDeck.get(row.deck_id);
      if (!deck) byDeck.set(row.deck_id, (deck = { rows: [], newCards: 0 }));
      if (row.state === "new") deck.newCards++;
      else if (Number.isFinite(new Date(row.due_date).getTime())) deck.rows.push(row);
    }
    const dueDayOf = (row: SimulationCardRow) => {
      const due = new Date(row.due_date).getTime();
      return due < start ? Math.floor((due - start) / 86400000) : due >= bounds[days] ? days : dayIndex(bounds, due);
    };
    const fsrs6Cards = (deckRows: SimulationCardRow[]): SimulationCard[] =>
      deckRows
        .map((row) => {
          const last = row.last_reviewed ? new Date(row.last_reviewed).getTime() : NaN;
          return { state: reviewStateOf(row), lastReview: (last - start) / 86400000, dueDay: dueDayOf(row) };
        })
        .filter((card) => card.state.stability > 0);
    const models = this.deckModels();
    const fsrs7Cards = async (deckRows: SimulationCardRow[], weights: number[]): Promise<SimulationCard<Fsrs7MemoryState>[]> => {
      const byCard = await models.histories();
      const cards: SimulationCard<Fsrs7MemoryState>[] = [];
      for (const row of deckRows) {
        const memory = fsrs7MemoryOfRow(row, byCard.get(row.id) ?? [], weights);
        if (memory) cards.push({ state: memory.state, lastReview: (memory.lastReviewedAt - start) / 86400000, dueDay: dueDayOf(row) });
      }
      return cards;
    };

    const [pace, studied, split] = await Promise.all([
      this.getNewCardPace(scoped, 30, now),
      this.db.getDailyReviewCountsBatch(rollover),
      this.gradeSplit(scoped),
    ]);
    const studiedToday = new Map(studied.map((row) => [row.deckId, row]));
    const decks: AnySimulationDeck[] = [];
    for (const [deckId, deck] of byDeck) {
      const profile = (await this.db.getDeckWithProfile(deckId))?.profile ?? DEFAULT_DECK_PROFILE;
      const today = studiedToday.get(deckId);
      // A custom deck takes on no new cards of its own; only its cards' reviews are simulated.
      const newPerDay: number[] = scoped.custom ? [] : planNewCards([{ remaining: deck.newCards, profile, pace: pace.get(deckId) ?? 0 }], days);
      if (newPerDay.length > 0) {
        newPerDay[0] = Math.min(newPerDay[0], Math.max(0, newCardLimit(profile) - (today?.newCount ?? 0)));
      }
      const reviewLimit =
        profile.hasReviewCardsLimitEnabled && profile.reviewCardsPerDay > 0 ? profile.reviewCardsPerDay : Infinity;
      const limits = { newPerDay, reviewLimit, firstDayReviewLimit: Math.max(0, reviewLimit - (today?.reviewCount ?? 0)) };
      const { model, weights } = await models.of(profile);
      if (model === "fsrs-7") {
        const config = profile.fsrs;
        const retention = validateRequestRetention(config.requestRetention)
          ? config.requestRetention
          : DEFAULT_FSRS_PARAMETERS.requestRetention;
        decks.push({
          ...limits,
          model: fsrs7SimulationModel(
            weights,
            retention,
            getMinMinutesForProfile(config.profile),
            getMaxIntervalDaysForProfile(config.profile)
          ),
          cards: await fsrs7Cards(deck.rows, weights),
        });
      } else {
        decks.push({
          ...limits,
          model: fsrs6SimulationModel(this.trainedFsrs6(profile, weights)),
          cards: fsrs6Cards(deck.rows),
        });
      }
    }

    // One run at a time, so the screen stays responsive between them.
    const simulated: SimulatedDay[][] = [];
    for (let run = 0; run < Math.max(1, runs); run++) {
      await yieldToUI();
      simulated.push(runSimulation(decks, split.grades, days, { seed: run + 1 }));
    }
    const mean = (i: number, key: keyof SimulatedDay) =>
      simulated.reduce((sum, result) => sum + result[i][key], 0) / simulated.length;
    return {
      days: bounds.slice(0, days).map((ms, i) => ({
        date: toLocalDateString(new Date(ms)),
        reviews: mean(i, "reviews"),
        repeats: mean(i, "repeats"),
        learned: mean(i, "learned"),
        backlog: mean(i, "backlog"),
        remembered: mean(i, "remembered"),
      })),
      secondsPerReview: split.secondsPerReview,
      totalCards: rows.length,
      newCards: [...byDeck.values()].reduce((sum, deck) => sum + deck.newCards, 0),
    };
  }

  /** How the decks' logs grade first reviews and remembered ones, and how long a timed review takes. */
  private async gradeSplit(scope: StatisticsScope): Promise<{ grades: GradeSplit; secondsPerReview: number | null }> {
    const scoped = await this.scopeOf(scope);
    const logs = await this.logsOf(scoped);
    // Returns within a day are left out of the remembered split: the answer was seen minutes before.
    const rows = await this.db.querySql<GradeSplitRow>(
      `SELECT rl.rating AS rating,
        SUM(CASE WHEN rl.old_state = 'new' THEN 1 ELSE 0 END) AS first,
        SUM(CASE WHEN rl.old_state = 'review' AND rl.elapsed_days >= 1 THEN 1 ELSE 0 END) AS later,
        SUM(CASE WHEN rl.time_elapsed_ms BETWEEN 1 AND 600000 THEN rl.time_elapsed_ms ELSE 0 END) AS ms,
        SUM(CASE WHEN rl.time_elapsed_ms BETWEEN 1 AND 600000 THEN 1 ELSE 0 END) AS timed
      FROM ${logs.from} WHERE ${logs.inDecks}
      GROUP BY rl.rating`,
      scoped.params,
      { asObject: true }
    );
    const of = (rating: number) => rows.find((row) => row.rating === rating);
    const first = [1, 2, 3, 4].map((rating) => of(rating)?.first ?? 0);
    const recalled = [2, 3, 4].map((rating) => of(rating)?.later ?? 0);
    const timed = rows.reduce((sum, row) => sum + (row.timed ?? 0), 0);
    const ms = rows.reduce((sum, row) => sum + (row.ms ?? 0), 0);
    return { grades: blendGradeSplit(first, recalled), secondsPerReview: timed > 0 ? ms / timed / 1000 : null };
  }

  /** The projected backlog on each of `days`, matched by date; null where the simulation has no such day. */
  backlogOnDays(
    days: readonly { date: string }[],
    backlog: readonly BacklogForecastData[]
  ): (number | null)[] {
    const byDate = new Map(backlog.map((day) => [day.date, day.projectedBacklog]));
    return days.map((day) => byDate.get(day.date) ?? null);
  }

  /** The FSRS the scheduler reviews a deck's cards with; unusable stored settings fall back to the defaults. */
  private async schedulerFsrs(
    profile: Pick<DeckProfile, "fsrs">,
    nextDayStartsAt: number,
    trainedWeights: () => Promise<number[] | undefined>
  ): Promise<FSRS> {
    const config = profile.fsrs ?? DEFAULT_DECK_PROFILE.fsrs;
    return new FSRS({
      requestRetention: validateRequestRetention(config.requestRetention)
        ? config.requestRetention
        : DEFAULT_FSRS_PARAMETERS.requestRetention,
      profile: config.profile,
      weights: config.profile === "TRAINED" ? await trainedWeights() : undefined,
      nextDayStartsAt,
    });
  }

  private deckModels(): DeckModels {
    let sets: Promise<ActiveModelSets> | undefined;
    let histories: Promise<Map<string, MemoryReview[]>> | undefined;
    return {
      of: async (profile) =>
        deckModel((profile.fsrs ?? DEFAULT_DECK_PROFILE.fsrs).profile, await (sets ??= activeModelSets(this.db))),
      histories: () => (histories ??= allMemoryReviews(this.db)),
    };
  }

  /** FSRS-6 with a deck's trained weights, for a deck that still schedules with them. */
  private trainedFsrs6(profile: Pick<DeckProfile, "fsrs">, weights: number[]): FSRS {
    const retention = profile.fsrs?.requestRetention;
    return new FSRS({
      requestRetention: retention !== undefined && validateRequestRetention(retention) ? retention : DEFAULT_FSRS_PARAMETERS.requestRetention,
      profile: "TRAINED",
      weights,
      nextDayStartsAt: this.settings.review.nextDayStartsAt,
    });
  }

  /** The trained weight set the TRAINED profile uses, if there is a usable one. */
  private async activeTrainedWeights(): Promise<number[] | undefined> {
    return usableTrainedWeights(await this.db.getActiveTrainedWeightSet());
  }

  /** A deck's daily review capacity: its review limit, else its average over the `windowDays` before `start`. */
  private async computeCapacity(
    deckId: string,
    profile: Pick<DeckProfile, "hasReviewCardsLimitEnabled" | "reviewCardsPerDay">,
    start: Date,
    windowDays: number
  ): Promise<number> {
    if (profile.hasReviewCardsLimitEnabled && profile.reviewCardsPerDay > 0) {
      return profile.reviewCardsPerDay;
    }
    const reviewed = await this.db.countReviewCardDays(
      deckId,
      studyDayStartAfter(start, this.settings.review.nextDayStartsAt, -windowDays).toISOString(),
      start.toISOString(),
      this.settings.review.nextDayStartsAt
    );
    return Math.max(0, reviewed / windowDays);
  }

  /**
   * Create FSRS instance with deck-specific configuration
   */
  getFilteredForecastData(
    statistics: Statistics | null,
    maxDays: number,
    onlyNonZero = false
  ): FutureDueData[] {
    if (!statistics?.forecast || statistics.forecast.length === 0) {
      return [];
    }

    const actualForecast = statistics.forecast.slice(
      0,
      Math.min(maxDays, statistics.forecast.length)
    );

    if (onlyNonZero) {
      return actualForecast.filter((day) => day.dueCount > 0).slice(0, maxDays);
    }

    return actualForecast;
  }

  /**
   * Calculate forecast statistics
   */
  calculateForecastStats(
    statistics: Statistics | null,
    flashcards: Flashcard[],
    timeframeDays: number,
    now: Date = new Date()
  ) {
    if (!statistics?.forecast || statistics.forecast.length === 0) {
      return {
        totalReviews: 0,
        averagePerDay: 0,
        dueTomorrow: 0,
        dailyLoad: 0,
      };
    }

    const actualForecast = statistics.forecast.slice(0, timeframeDays);
    const totalReviews = actualForecast.reduce(
      (sum, day) => sum + day.dueCount,
      0
    );
    const averagePerDay = totalReviews / Math.max(1, actualForecast.length);
    const dueTomorrow = this.getDueTomorrow(statistics, now);

    // Calculate average daily load over the period
    const nonZeroDays = actualForecast.filter((day) => day.dueCount > 0);
    const dailyLoad =
      nonZeroDays.length > 0
        ? nonZeroDays.reduce((sum, day) => sum + day.dueCount, 0) /
          nonZeroDays.length
        : 0;

    return {
      totalReviews: Math.round(totalReviews),
      averagePerDay: Math.round(averagePerDay * 10) / 10,
      dueTomorrow,
      dailyLoad: Math.round(dailyLoad * 10) / 10,
    };
  }

  /**
   * Get deck statistics with optional daily limit respect
   */
  async getDeckStats(
    deckId: string,
    respectDailyLimits = true,
    globalDailyRemaining = Infinity
  ): Promise<DeckStats> {
    // Get basic deck stats
    const totalCards = await this.db.countTotalCards(deckId);
    const newCards = await this.db.countNewCards(deckId);
    const dueCards = await this.db.countDueCards(deckId);
    const matureCards = await this.db.getFlashcardsByDeck(deckId);
    const matureCount = matureCards.filter(isCardMature).length;

    let finalNewCount = newCards;
    let finalDueCount = dueCards;

    // Apply daily limits if requested
    if (respectDailyLimits) {
      const deck = await this.db.getDeckWithProfile(deckId);
      if (deck) {
        const dailyCounts = await this.db.getDailyReviewCounts(deckId);

        // Apply new card limits
        if (
          deck.profile.hasNewCardsLimitEnabled &&
          deck.profile.newCardsPerDay >= 0
        ) {
          if (deck.profile.newCardsPerDay === 0) {
            finalNewCount = 0;
          } else {
            const remainingNew = Math.max(
              0,
              deck.profile.newCardsPerDay - dailyCounts.newCount
            );
            finalNewCount = Math.min(newCards, remainingNew);
          }
        }

        // Apply review card limits
        if (
          deck.profile.hasReviewCardsLimitEnabled &&
          deck.profile.reviewCardsPerDay >= 0
        ) {
          if (deck.profile.reviewCardsPerDay === 0) {
            finalDueCount = 0;
          } else {
            const remainingReview = Math.max(
              0,
              deck.profile.reviewCardsPerDay - dailyCounts.reviewCount
            );
            finalDueCount = Math.min(dueCards, remainingReview);
          }
        }
      }
    }

    // The global daily cap is shared across decks: reviews take it first, new cards the rest.
    finalDueCount = Math.min(finalDueCount, globalDailyRemaining);
    finalNewCount = Math.min(finalNewCount, Math.max(0, globalDailyRemaining - finalDueCount));

    return {
      deckId,
      newCount: finalNewCount,
      dueCount: finalDueCount,
      totalCount: totalCards,
      matureCount,
    };
  }

  /**
   * Get statistics for a deck group (aggregates stats from all decks in the group)
   */
  async getDeckGroupStats(deckGroup: DeckGroup): Promise<DeckStats> {
    let totalNew = 0;
    let totalDue = 0;
    let totalCount = 0;
    let totalMature = 0;

    for (const deckId of deckGroup.deckIds) {
      const stats = await this.getDeckStats(deckId);
      totalNew += stats.newCount;
      totalDue += stats.dueCount;
      totalCount += stats.totalCount;
      totalMature += stats.matureCount;
    }

    const { generateDeckGroupId } = await import("../utils/hash");
    return {
      deckId: generateDeckGroupId(deckGroup.tag),
      newCount: totalNew,
      dueCount: totalDue,
      totalCount: totalCount,
      matureCount: totalMature,
    };
  }

  /**
   * Get statistics for all decks
   */
  async getAllDeckStats(): Promise<DeckStats[]> {
    const decks = await this.db.getAllDecks();
    const stats = [];

    for (const deck of decks) {
      const deckStats = await this.getDeckStats(deck.id);
      stats.push(deckStats);
    }

    return stats;
  }

  /**
   * Get study statistics (total and past month hours)
   */
  /** The all-time total from the kept totals, the month and week from the logs since a month ago; null without them. */
  private async readStudyTimeFromTotals(monthAgo: Date, weekAgo: Date): Promise<StudyTimeRow | null> {
    if (!(await this.keptTotalsCurrent())) return null;
    const [all] = await this.db.querySql<{ total_ms: number }>(
      "SELECT COALESCE(SUM(time_ms), 0) AS total_ms FROM review_totals",
      [],
      { asObject: true }
    );
    const [recent] = await this.db.querySql<{ month_ms: number; week_ms: number }>(
      `SELECT COALESCE(SUM(time_elapsed_ms), 0) AS month_ms,
              COALESCE(SUM(CASE WHEN reviewed_at >= ? THEN time_elapsed_ms ELSE 0 END), 0) AS week_ms
       FROM review_logs WHERE reviewed_at >= ?`,
      [weekAgo.toISOString(), monthAgo.toISOString()],
      { asObject: true }
    );
    return { total_ms: all?.total_ms ?? 0, month_ms: recent?.month_ms ?? 0, week_ms: recent?.week_ms ?? 0 };
  }

  private async sumStudyTime(monthAgo: Date, weekAgo: Date): Promise<StudyTimeRow> {
    // Summed in SQL rather than loading every review log; reviewed_at is ISO text.
    const sql = `
      SELECT
        COALESCE(SUM(time_elapsed_ms), 0) AS total_ms,
        COALESCE(SUM(CASE WHEN reviewed_at >= ? THEN time_elapsed_ms ELSE 0 END), 0) AS month_ms,
        COALESCE(SUM(CASE WHEN reviewed_at >= ? THEN time_elapsed_ms ELSE 0 END), 0) AS week_ms
      FROM review_logs
    `;
    const rows = await this.db.querySql<StudyTimeRow>(sql, [monthAgo.toISOString(), weekAgo.toISOString()], {
      asObject: true,
    });
    return rows[0] ?? { total_ms: 0, month_ms: 0, week_ms: 0 };
  }

  async getStudyStats(): Promise<{
    totalHours: number;
    pastMonthHours: number;
    pastWeekHours: number;
  }> {
    const oneMonthAgo = new Date();
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
    const oneWeekAgo = new Date();
    oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);

    const r =
      (await this.readStudyTimeFromTotals(oneMonthAgo, oneWeekAgo)) ?? (await this.sumStudyTime(oneMonthAgo, oneWeekAgo));
    const HOUR_MS = 1000 * 60 * 60;
    return {
      totalHours: (r.total_ms || 0) / HOUR_MS,
      pastMonthHours: (r.month_ms || 0) / HOUR_MS,
      pastWeekHours: (r.week_ms || 0) / HOUR_MS,
    };
  }
}
