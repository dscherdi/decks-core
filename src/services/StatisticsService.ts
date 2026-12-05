import type { IDatabaseService, ILogger } from "../database/DatabaseService.interface";
import {
  type Statistics,
  type DailyStats,
  type Flashcard,
  type DeckProfile,
  type DeckStats,
  type DeckGroup,
  DEFAULT_DECK_PROFILE,
  type SimulatedCardState,
  type MaturityProgressionResult,
  type ForecastData,
  type HeldLevel,
  HELD_LEVELS,
  MATURE_STABILITY_DAYS,
  MATURITY_LEVEL_DAYS,
  isCardMature,
} from "../database/types";
import type { DecksSettings } from "../settings";
import { FSRS, intervalStudyDays, reviewStateOf, type RatingLabel } from "../algorithm/fsrs";
import {
  DEFAULT_FSRS_PARAMETERS,
  validateFSRSWeights,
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
      const studyDays = intervalStudyDays(minutes);
      // Day-scale intervals land on a study day's start, as the scheduler sets them.
      let due: number;
      if (studyDays === null) due = at + minutes * 60000;
      else if (regular[day]) due = bounds[Math.min(day + studyDays, days)];
      else due = fsrs.dueAfter(new Date(at), minutes).getTime();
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
  /** The deck ids its conditions take, once each. */
  params: string[];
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

  /**
   * Review logs of the given decks: read in storage order when the decks hold a quarter of the cards or more,
   * which a long history scans faster than it looks up card by card; card by card for a few decks.
   */
  private async logsOfDecks(deckIds: string[]): Promise<ReviewLogSource> {
    const placeholders = deckIds.map(() => "?").join(",");
    const [row] = await this.db.querySql<CardShareRow>(
      `SELECT (SELECT COUNT(*) FROM flashcards WHERE deck_id IN (${placeholders})) AS chosen,
              (SELECT COUNT(*) FROM flashcards) AS total`,
      deckIds,
      { asObject: true }
    );
    const scan = !!row && row.total > 0 && row.chosen * SCAN_SHARE_DENOMINATOR >= row.total;
    return scan
      ? {
          from: "review_logs rl",
          inDecks: `+rl.flashcard_id IN (SELECT id FROM flashcards WHERE deck_id IN (${placeholders}))`,
          byCard: false,
        }
      : {
          from: "review_logs rl JOIN flashcards f ON rl.flashcard_id = f.id",
          inDecks: `f.deck_id IN (${placeholders})`,
          byCard: true,
        };
  }

  /**
   * Get overall statistics with deck and timeframe filters
   */
  async getOverallStatistics(
    deckIds: string[] = [],
    timeframe: StatisticsTimeframe = "12months",
    now: Date = new Date()
  ): Promise<Statistics> {
    try {
      const period = overviewPeriod(timeframe, now);
      this.logger.debug(
        `[StatisticsService] Querying stats from ${period.start} to ${period.end} (${period.days ?? "all"} days), deckIds: ${deckIds.length > 0 ? deckIds.join(",") : "all"}`
      );
      return await this.overallFrom(
        {
          // A year whatever the period: the activity summary's longest window is this year.
          daily: await this.getReviewsByDateDetailed(365, deckIds, now),
          answers: await this.getAnswerButtonStatsForPeriod(period.start, period.end, deckIds),
          pace: await this.getPaceStatsForPeriod(period.start, period.end, deckIds),
        },
        deckIds,
        now
      );
    } catch (error) {
      this.logger.error("Failed to get overall statistics:", error);
      return emptyStatistics();
    }
  }

  /** The overview from its review windows, with the card-side parts read here. */
  private async overallFrom(year: ReviewYear, deckIds: string[], now: Date): Promise<Statistics> {
    const cardCounts = await this.getCardCountsByMaturity(deckIds);
    const intervalData = await this.getIntervalDistribution(deckIds);
    const forecastData = await this.getForecastDueCards(30, deckIds, now);
    const { again, hard, good, easy } = year.answers;
    const inPeriod = again + hard + good + easy;
    const retentionRate = inPeriod > 0 ? ((hard + good + easy) / inPeriod) * 100 : 0;
    // All time, not just the period.
    const { totalReviews, totalTimeMs } = await this.getReviewTotals(deckIds);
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
    deckIds: string[],
    timeframe: StatisticsTimeframe,
    ratingDays: number,
    activityDays: number,
    now: Date = new Date()
  ): Promise<StatisticsScreen> {
    const period = overviewPeriod(timeframe, now);
    if (period.days !== null && ratingDays > 0 && activityDays > 0) {
      try {
        const windows = await this.readReviewWindows(deckIds, period, ratingDays, activityDays, now);
        const overall = await this.overallFrom(windows.year, deckIds, now);
        const retention = await this.getTrueRetentionStats(deckIds);
        return { overall, byRating: windows.byRating, retention, activity: windows.activity };
      } catch (error) {
        this.logger.error("Failed to read the statistics windows together; reading them one by one:", error);
      }
    }
    const overall = await this.getOverallStatistics(deckIds, timeframe, now);
    const byRating = await this.getReviewsByDateAndRating(ratingDays, deckIds, now);
    const retention = await this.getTrueRetentionStats(deckIds);
    const activity = await this.getReviewCountsByDate(activityDays, deckIds, now);
    return { overall, byRating, retention, activity };
  }

  /**
   * The reviews of every window from the earliest start, read once: each local day, cut at every window's start, is
   * summed through the date index; later or non-UTC reviews, and decks read card by card, are grouped by day key.
   */
  private async readReviewWindows(
    deckIds: string[],
    period: OverviewPeriod,
    ratingDays: number,
    activityDays: number,
    now: Date
  ): Promise<{ year: ReviewYear; byRating: Map<string, RatingCounts>; activity: Map<string, number> }> {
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
    const scope = await this.quarterHourScope(deckIds, false);
    if (scope) {
      const segments = windowSegments(starts, earliest, until);
      const spans = segments.map((segment) => ({ lo: segment.lo, loIn: true, hi: segment.hi, hiIn: false }));
      const sums = await this.sumSpans(spans, SCREEN_COLUMNS, scope);
      parts.push(...segments.map((segment, i) => windowPart(segment, sums[i])));
      const logs = scope.inScope ? { from: "review_logs rl", inDecks: scope.inScope, byCard: false } : null;
      const after = `rl.reviewed_at >= '${new Date(until).toISOString()}'`;
      parts.push(...(await this.readGroupedWindows(starts, new Date(earliest), now, logs, scope.params, after)));
      return screenWindows(parts.filter((part) => part.reviews > 0));
    }
    const logs = deckIds.length === 0 ? null : await this.logsOfDecks(deckIds);
    let grouped = `rl.reviewed_at >= '${new Date(earliest).toISOString()}'`;
    if (!logs?.byCard) {
      parts.push(...(await this.readWindowSegments(windowSegments(starts, earliest, until), logs, deckIds)));
      grouped += ` AND (rl.reviewed_at >= '${new Date(until).toISOString()}' OR substr(rl.reviewed_at, -1) <> 'Z')`;
    }
    parts.push(...(await this.readGroupedWindows(starts, new Date(earliest), now, logs, deckIds, grouped)));
    return screenWindows(parts.filter((part) => part.reviews > 0));
  }

  private async readWindowSegments(segments: WindowSegment[], logs: ReviewLogSource | null, deckIds: string[]): Promise<WindowPart[]> {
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
    const rows = await this.db.querySql<{ i: number; sums: string }>(sql, deckIds, { asObject: true });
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
  private async quarterHourScope(deckIds: string[], existing: boolean): Promise<QuarterHourScope | null> {
    try {
      const entries = await this.db.querySql<SchemaEntry>(REVIEW_QUARTER_HOURS_STATE_SQL, [], { asObject: true });
      if (reviewQuarterHoursState(entries) !== "current") return null;
      const [unplaced] = await this.db.querySql<{ n: number }>(REVIEW_QUARTER_HOURS_UNPLACED_SQL, [], { asObject: true });
      if ((unplaced?.n ?? 0) > 0) return null;
      if (deckIds.length === 0 && !existing) return { inScope: "", params: [], outside: null };
      if (!(await this.keptTotalsCurrent())) return null;
      const inDecks = deckIds.length === 0 ? "" : ` AND f.deck_id IN (${deckIds.map(() => "?").join(",")})`;
      const left = `NOT EXISTS (SELECT 1 FROM flashcards f WHERE f.id = t.flashcard_id${inDecks})`;
      const [share] = await this.db.querySql<{ outside: number; total: number }>(
        `SELECT COALESCE(SUM(CASE WHEN ${left} THEN t.reviews ELSE 0 END), 0) AS outside, COALESCE(SUM(t.reviews), 0) AS total
        FROM review_totals t`,
        deckIds,
        { asObject: true }
      );
      const outside = share?.outside ?? 0;
      if (outside * SCAN_SHARE_DENOMINATOR > (share?.total ?? 0)) return null;
      const cards = deckIds.length === 0 ? "SELECT id FROM flashcards" : `SELECT id FROM flashcards WHERE deck_id IN (${deckIds.map(() => "?").join(",")})`;
      return {
        inScope: `+rl.flashcard_id IN (${cards})`,
        params: deckIds,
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
    deckIds: string[],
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
    const params = [iso(starts.daily), iso(starts.periodStart), iso(starts.periodEnd), iso(starts.rating), iso(starts.activity), ...deckIds];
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
    deckIds: string[] = [],
    now: Date = new Date()
  ): Promise<Map<string, DailyDetail>> {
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
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
      sql = `
        SELECT ${columns}
        FROM review_logs rl
        WHERE rl.reviewed_at >= ?
        GROUP BY day_key
      `;
      params = [startDate.toISOString()];
    } else {
      const logs = await this.logsOfDecks(deckIds);
      sql = `
        SELECT ${columns}
        FROM ${logs.from}
        WHERE ${logs.inDecks} AND rl.reviewed_at >= ?
        GROUP BY day_key
      `;
      params = [...deckIds, startDate.toISOString()];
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
    deckIds: string[] = []
  ): Promise<{ again: number; hard: number; good: number; easy: number }> {
    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
      sql = `
        SELECT rl.rating_label, COUNT(*) as count
        FROM review_logs rl
        WHERE rl.reviewed_at >= ? AND rl.reviewed_at <= ?
        GROUP BY rl.rating_label
      `;
      params = [startDate, endDate];
    } else {
      const logs = await this.logsOfDecks(deckIds);
      sql = `
        SELECT rl.rating_label, COUNT(*) as count
        FROM ${logs.from}
        WHERE rl.reviewed_at >= ? AND rl.reviewed_at <= ? AND ${logs.inDecks}
        GROUP BY rl.rating_label
      `;
      params = [startDate, endDate, ...deckIds];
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
    deckIds: string[] = [],
    now: Date = new Date()
  ): Promise<Pick<Statistics, "averagePace" | "forecast">> {
    const start = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const pace = await this.getPaceStatsForPeriod(start, now.toISOString(), deckIds);
    const forecast = await this.getForecastDueCards(30, deckIds, now);
    return { averagePace: pace.averagePace, forecast };
  }

  /**
   * Get pace statistics (average time per review, total time)
   */
  private async getPaceStatsForPeriod(
    startDate: string,
    endDate: string,
    deckIds: string[] = []
  ): Promise<{ averagePace: number; totalTime: number }> {
    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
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
      const logs = await this.logsOfDecks(deckIds);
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
      params = [startDate, endDate, ...deckIds];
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
    deckIds: string[] = [],
    now: Date = new Date()
  ): Promise<ForecastData[]> {
    const { late, days: forecast } = await this.getDueForecast(deckIds, days, now);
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
  async getDueForecast(deckIds: string[], days: number, now: Date = new Date()): Promise<DueForecast> {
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
    const placeholders = deckIds.map(() => "?").join(",");
    const inDecks = deckIds.length === 0 ? "" : ` AND deck_id IN (${placeholders})`;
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
      this.db.querySql<ForecastRow>(sql, [todayStart.toISOString(), forecastEnd.toISOString(), nowIso, ...deckIds], {
        asObject: true,
      }),
      this.db.querySql<CountResult>(overdueSql, [todayStart.toISOString(), nowIso, ...deckIds], { asObject: true }),
    ]);

    return {
      late: overdueResults[0]?.count || 0,
      days: results.map((row) => ({ date: row.date, dueCount: row.due_count || 0, count: row.due_count || 0 })),
    };
  }

  /**
   * Get deck IDs for a given filter
   */
  getDeckIdsFromFilter(
    deckFilter: string,
    availableDecks: { id: string; name: string; tag: string }[] = []
  ): string[] {
    if (deckFilter === "all") {
      return availableDecks.map((deck) => deck.id);
    } else if (deckFilter.startsWith("deck:")) {
      return [deckFilter.replace("deck:", "")];
    } else if (deckFilter.startsWith("tag:")) {
      const tag = deckFilter.replace("tag:", "");
      return availableDecks
        .filter((deck) => deck.tag === tag)
        .map((deck) => deck.id);
    }
    return [];
  }

  /**
   * Get available decks and tags for filtering
   */
  async getAvailableDecksAndTags(): Promise<{
    decks: { id: string; name: string; tag: string }[];
    tags: string[];
  }> {
    // console.log("[StatisticsService] Getting available decks and tags...");
    const decks = await this.db.getAllDecks();
    const tags = [...new Set(decks.map((deck) => deck.tag))];
    // console.log(
    //     `[StatisticsService] Found ${decks.length} decks and ${tags.length} unique tags`
    // );
    return { decks, tags };
  }

  /**
   * Get review count by date for heatmap - uses database aggregation
   */
  async getReviewCountsByDate(
    days: number,
    deckIds: string[] = [],
    now: Date = new Date()
  ): Promise<Map<string, number>> {
    const startDate = daysBefore(now, days);
    // days <= 0 means all time, so the heatmap can reach older (e.g. migrated) reviews.
    const allTime = days <= 0;

    let sql: string;
    let params: (string | number | null)[];

    // All time reaches back further than the key's offsets need to; older reviews go through 'localtime'.
    const day = reviewDayKey("rl.reviewed_at", allTime ? new Date(now.getTime() - ALL_TIME_DAY_KEYS_MS) : startDate, now);

    if (deckIds.length === 0) {
      sql = `
        SELECT ${day} as day_key, COUNT(*) as count
        FROM review_logs rl
        ${allTime ? "" : "WHERE rl.reviewed_at >= ?"}
        GROUP BY day_key
      `;
      params = allTime ? [] : [startDate.toISOString()];
    } else {
      const logs = await this.logsOfDecks(deckIds);
      sql = `
        SELECT ${day} as day_key, COUNT(*) as count
        FROM ${logs.from}
        WHERE ${logs.inDecks}${allTime ? "" : " AND rl.reviewed_at >= ?"}
        GROUP BY day_key
      `;
      params = allTime ? [...deckIds] : [...deckIds, startDate.toISOString()];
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
  async getCardCountsByMaturity(deckIds: string[] = []): Promise<{
    new: number;
    young: number;
    mature: number;
  }> {
    const MATURITY_THRESHOLD = MATURE_STABILITY_DAYS;

    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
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
      const placeholders = deckIds.map(() => "?").join(",");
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
        WHERE deck_id IN (${placeholders})
        GROUP BY maturity_type
      `;
      params = [MATURITY_THRESHOLD, ...deckIds];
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
    deckIds: string[] = [],
    now: Date = new Date()
  ): Promise<Map<string, RatingCounts>> {
    const startDate = daysBefore(now, days);

    let sql: string;
    let params: (string | number | null)[];

    const day = reviewDayKey("rl.reviewed_at", startDate, now);

    if (deckIds.length === 0) {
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
      const logs = await this.logsOfDecks(deckIds);
      sql = `
        SELECT
          ${day} as day_key,
          rl.rating,
          COUNT(*) as count
        FROM ${logs.from}
        WHERE ${logs.inDecks} AND rl.reviewed_at >= ?
        GROUP BY day_key, rl.rating
      `;
      params = [...deckIds, startDate.toISOString()];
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
  async getReviewsByHour(deckIds: string[] = []): Promise<Map<number, number>> {
    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
      sql = `
        SELECT
          ${getLocalHourSQL("reviewed_at")} as hour,
          COUNT(*) as count
        FROM review_logs
        GROUP BY hour
      `;
      params = [];
    } else {
      const logs = await this.logsOfDecks(deckIds);
      sql = `
        SELECT
          ${getLocalHourSQL("rl.reviewed_at")} as hour,
          COUNT(*) as count
        FROM ${logs.from}
        WHERE ${logs.inDecks}
        GROUP BY hour
      `;
      params = [...deckIds];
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
    deckIds: string[] = []
  ): Promise<Map<number, number>> {
    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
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
      const logs = await this.logsOfDecks(deckIds);
      sql = `
        SELECT
          ${getLocalHourSQL("rl.reviewed_at")} as hour,
          COUNT(*) as total,
          SUM(CASE WHEN rl.rating >= 3 THEN 1 ELSE 0 END) as passed
        FROM ${logs.from}
        WHERE ${logs.inDecks}
        GROUP BY hour
      `;
      params = [...deckIds];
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
    deckIds: string[] = []
  ): Promise<Map<string, number>> {
    // Stability buckets matching chart expectations: "0-1d", "1-3d", "3-7d", "1-2w", "2-4w", "1-3m", "3-6m", "6m-1y", "1y+"
    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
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
      const placeholders = deckIds.map(() => "?").join(",");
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
        WHERE state = 'review' AND deck_id IN (${placeholders})
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [...deckIds];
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
    deckIds: string[] = []
  ): Promise<Map<string, number>> {
    // Difficulty buckets matching chart expectations: percentage ranges "0-10%", "10-20%", etc.
    // FSRS difficulty is 1-10 scale, convert to percentages
    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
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
      const placeholders = deckIds.map(() => "?").join(",");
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
        WHERE state = 'review' AND deck_id IN (${placeholders})
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [...deckIds];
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
    deckIds: string[] = []
  ): Promise<Map<string, number>> {
    // Interval buckets matching chart expectations: "1d", "2-3d", "4-7d", "1-2w", "2-3w", "1-2m", "2-4m", "4-6m", "6m-1y", "1y+"
    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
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
      const placeholders = deckIds.map(() => "?").join(",");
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
        WHERE deck_id IN (${placeholders})
          AND state != 'new'
        GROUP BY bucket
        ORDER BY bucket
      `;
      params = [...deckIds];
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
    deckIds: string[] = []
  ): Promise<Map<string, number>> {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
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
      const placeholders = deckIds.map(() => "?").join(",");
      sql = `
        SELECT
          ${getLocalDateSQL("created")} as date,
          COUNT(*) as count
        FROM flashcards
        WHERE deck_id IN (${placeholders}) AND created >= ?
        GROUP BY ${getLocalDateSQL("created")}
      `;
      params = [...deckIds, startDate.toISOString()];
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
   * Get retrievability distribution - database aggregation
   */
  async getRetrievabilityDistribution(
    deckIds: string[] = []
  ): Promise<Map<string, number>> {
    let sql: string;
    let params: (string | number | null)[];

    if (deckIds.length === 0) {
      sql = `
        SELECT
          CASE
            WHEN retrievability < 0.1 THEN '0-10%'
            WHEN retrievability < 0.2 THEN '10-20%'
            WHEN retrievability < 0.3 THEN '20-30%'
            WHEN retrievability < 0.4 THEN '30-40%'
            WHEN retrievability < 0.5 THEN '40-50%'
            WHEN retrievability < 0.6 THEN '50-60%'
            WHEN retrievability < 0.7 THEN '60-70%'
            WHEN retrievability < 0.8 THEN '70-80%'
            WHEN retrievability < 0.9 THEN '80-90%'
            ELSE '90-100%'
          END as bucket,
          COUNT(*) as count
        FROM review_logs
        WHERE retrievability IS NOT NULL AND retrievability >= 0
        GROUP BY bucket
      `;
      params = [];
    } else {
      const logs = await this.logsOfDecks(deckIds);
      sql = `
        SELECT
          CASE
            WHEN rl.retrievability < 0.1 THEN '0-10%'
            WHEN rl.retrievability < 0.2 THEN '10-20%'
            WHEN rl.retrievability < 0.3 THEN '20-30%'
            WHEN rl.retrievability < 0.4 THEN '30-40%'
            WHEN rl.retrievability < 0.5 THEN '40-50%'
            WHEN rl.retrievability < 0.6 THEN '50-60%'
            WHEN rl.retrievability < 0.7 THEN '60-70%'
            WHEN rl.retrievability < 0.8 THEN '70-80%'
            WHEN rl.retrievability < 0.9 THEN '80-90%'
            ELSE '90-100%'
          END as bucket,
          COUNT(*) as count
        FROM ${logs.from}
        WHERE ${logs.inDecks}
          AND rl.retrievability IS NOT NULL AND rl.retrievability >= 0
        GROUP BY bucket
      `;
      params = [...deckIds];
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
   * Get true retention statistics - database aggregation
   */
  async getTrueRetentionStats(deckIds: string[] = []): Promise<TrueRetentionStats> {
    const key = deckIds.join("\n");
    const made = this.passForRetention;
    this.passForRetention = null;
    const pass = made && made.key === key && Date.now() - made.at < PASS_REUSE_MS ? made.pass : this.readReviewPass(deckIds);
    return (await pass).retention;
  }

  /** Every review's count and time, summed in SQL; no deck ids means every log, as getAllReviewLogs. */
  private async getReviewTotals(
    deckIds: string[]
  ): Promise<{ totalReviews: number; totalTimeMs: number }> {
    // Totals and true retention share one pass over the review logs; the retention call that follows takes it.
    const pass = this.readReviewPass(deckIds);
    this.passForRetention = { key: deckIds.join("\n"), at: Date.now(), pass };
    const { totalReviews, totalTimeMs } = await pass;
    return { totalReviews, totalTimeMs };
  }

  private async readReviewPass(deckIds: string[]): Promise<ReviewPass> {
    const row = (await this.readKeptTotals(deckIds)) ?? (await this.sumReviewLogs(deckIds));
    return { totalReviews: row?.reviews ?? 0, totalTimeMs: row?.time_ms ?? 0, retention: retentionOf(row) };
  }

  /** Retention, first studies and the retention target over a stretch of days; no start reaches back to the first review. */
  async getPeriodSummary(
    deckIds: string[],
    range: { start: Date | null; end: Date },
    now: Date = new Date()
  ): Promise<PeriodSummary> {
    const studied = await this.studiedCardsByDeck(deckIds);
    const target = await this.retentionTarget(studied);
    // All time up to now: the kept totals answer without reading every review.
    if (range.start === null && range.end.getTime() >= now.getTime()) {
      const pass = await this.readReviewPass(deckIds);
      const learned = [...studied.values()].reduce((sum, n) => sum + n, 0);
      return { retention: pass.retention, learned, target };
    }
    const logs = deckIds.length === 0 ? null : await this.logsOfDecks(deckIds);
    const where = [range.start ? "rl.reviewed_at >= ?" : "", "rl.reviewed_at <= ?", logs ? logs.inDecks : ""];
    const sql = `SELECT ${reviewTotalsSelect("rl")},
        COALESCE(SUM(CASE WHEN rl.old_state = 'new' THEN 1 ELSE 0 END), 0) AS learned
      FROM ${logs ? logs.from : "review_logs rl"} WHERE ${where.filter((part) => part !== "").join(" AND ")}`;
    const params = [...(range.start ? [range.start.toISOString()] : []), range.end.toISOString(), ...deckIds];
    const [row] = await this.db.querySql<PeriodPassRow>(sql, params, { asObject: true });
    return { retention: retentionOf(row), learned: row?.learned ?? 0, target };
  }

  /** Review-state cards per deck. */
  private async studiedCardsByDeck(deckIds: string[]): Promise<Map<string, number>> {
    const inDecks = deckIds.length === 0 ? "" : ` AND deck_id IN (${deckIds.map(() => "?").join(",")})`;
    const rows = await this.db.querySql<{ deck_id: string; n: number }>(
      `SELECT deck_id, COUNT(*) AS n FROM flashcards WHERE state = 'review'${inDecks} GROUP BY deck_id`,
      deckIds,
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
    deckIds: string[],
    range: { start: Date | null; end: Date },
    now: Date = new Date()
  ): Promise<KnowledgePoint[]> {
    const end = new Date(Math.min(range.end.getTime(), now.getTime()));
    const scope = await this.quarterHourScope(deckIds, true);
    const logs = scope || deckIds.length === 0 ? null : await this.logsOfDecks(deckIds);
    const from = logs ? logs.from : "review_logs rl";
    // Only the reviews of cards still here, whose levels now the walk starts from.
    const inDecks = scope ? scope.inScope : logs ? logs.inDecks : "rl.flashcard_id IN (SELECT id FROM flashcards)";
    let start = range.start;
    if (!start) {
      const [first] = await this.db.querySql<{ at: string }>(
        `SELECT rl.reviewed_at AS at FROM ${from} WHERE ${inDecks} ORDER BY rl.reviewed_at LIMIT 1`,
        deckIds,
        { asObject: true }
      );
      start = first ? new Date(first.at) : end;
    }
    const points = knowledgePoints(start, end);
    const current = await this.heldLevels(deckIds);
    // changes[i] is what the reviews after moment i - 1 up to moment i did; the last is after `end`.
    const changes = Array.from({ length: points.length + 1 }, () => emptyHeld());
    if (scope) {
      const spans = points.map((at, i) => ({ lo: at.toISOString(), loIn: false, hi: points[i + 1]?.toISOString() ?? null, hiIn: true }));
      const sums = await this.sumSpans(spans, HELD_COLUMNS, scope);
      sums.forEach((values, i) => HELD_LEVELS.forEach((level, k) => (changes[i + 1][level] += values[k])));
    } else {
      await this.readLevelChanges(points, from, inDecks, deckIds, changes);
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
    deckIds: string[],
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
        deckIds,
        { asObject: true }
      );
      for (const row of rows) add(row.i, row.sums);
    }
    // After the last moment, with no upper bound.
    const [after] = await this.db.querySql<{ sums: string }>(
      `SELECT json_array(${sums.join(", ")}) AS sums FROM ${from} WHERE rl.reviewed_at > ? AND ${inDecks}`,
      [points[points.length - 1].toISOString(), ...deckIds],
      { asObject: true }
    );
    add(points.length, after?.sums ?? null);
  }

  /** Reviewed cards at each level now. */
  private async heldLevels(deckIds: string[]): Promise<Record<HeldLevel, number>> {
    const inDecks = deckIds.length === 0 ? "" : `WHERE deck_id IN (${deckIds.map(() => "?").join(",")})`;
    const rows = await this.db.querySql<{ level: string; n: number }>(
      `SELECT ${levelSql("state", "stability")} AS level, COUNT(*) AS n FROM flashcards ${inDecks} GROUP BY level`,
      deckIds,
      { asObject: true }
    );
    const levels = emptyHeld();
    for (const row of rows) if (isHeldLevel(row.level)) levels[row.level] = row.n;
    return levels;
  }

  /** Unsuspended leeches, one per note with its cards' lapses summed, most lapses first. */
  async getTroubleCards(deckIds: string[], leechThreshold: number, limit = 3): Promise<TroubleCards> {
    const inDecks = deckIds.length === 0 ? "" : ` AND deck_id IN (${deckIds.map(() => "?").join(",")})`;
    const rows = await this.db.querySql<TroubleRow>(
      `SELECT id, deck_id, front, back, lapses FROM flashcards WHERE lapses >= ? AND suspended_at IS NULL${inDecks}`,
      [leechThreshold, ...deckIds],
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
  async getNewCardPace(deckIds: string[], days: number, now: Date = new Date()): Promise<Map<string, number>> {
    const inDecks = deckIds.length === 0 ? "" : ` AND f.deck_id IN (${deckIds.map(() => "?").join(",")})`;
    const rows = await this.db.querySql<{ deck_id: string; n: number }>(
      `SELECT f.deck_id AS deck_id, COUNT(*) AS n
      FROM review_logs rl JOIN flashcards f ON rl.flashcard_id = f.id
      WHERE rl.old_state = 'new' AND rl.reviewed_at >= ?${inDecks}
      GROUP BY f.deck_id`,
      [daysBefore(now, days).toISOString(), ...deckIds],
      { asObject: true }
    );
    return new Map(rows.map((row) => [row.deck_id, row.n / days]));
  }

  /** The per-card totals the database keeps as reviews come and go; null where they aren't kept or are a later version's. */
  private async readKeptTotals(deckIds: string[]): Promise<ReviewPassRow | null> {
    if (!(await this.keptTotalsCurrent())) return null;
    const [row] = await this.db.querySql<ReviewPassRow>(reviewTotalsReadSQL(deckIds.length), deckIds, { asObject: true });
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

  private async sumReviewLogs(deckIds: string[]): Promise<ReviewPassRow | undefined> {
    const logs = deckIds.length === 0 ? null : await this.logsOfDecks(deckIds);
    const sql = `SELECT ${reviewTotalsSelect("rl")} FROM ${logs ? logs.from : "review_logs rl"}${logs ? ` WHERE ${logs.inDecks}` : ""}`;
    const [row] = await this.db.querySql<ReviewPassRow>(sql, deckIds, { asObject: true });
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
   * Extract empirical performance profile from user's review history
   * Analyzes last 1000 review logs to determine:
   * - Button distribution (Again/Hard/Good/Easy percentages)
   * - Stability growth ratios by rating (for validation only - FSRS class handles actual calculations)
   */
  private async calculateEmpiricalPerformanceProfile(
    deckIds: string[]
  ): Promise<{
    buttonDistribution: {
      again: number;
      hard: number;
      good: number;
      easy: number;
    };
    stabilityGrowthByRating: {
      1: number;
      2: number;
      3: number;
      4: number;
    };
    sampleSize: number;
    hasSufficientData: boolean;
  }> {
    const SAMPLE_SIZE = 1000;
    const MIN_SAMPLE_SIZE = 50;

    // Sort deckIds for deterministic query results
    const sortedDeckIds = [...deckIds].sort();

    // Query last 1000 review logs with stability data
    let sql: string;
    let params: (string | number | null)[];

    if (sortedDeckIds.length === 0) {
      sql = `
        SELECT
          rating,
          old_stability,
          new_stability
        FROM review_logs
        WHERE old_stability > 0
          AND new_stability > 0
          AND old_stability IS NOT NULL
          AND new_stability IS NOT NULL
        ORDER BY reviewed_at DESC
        LIMIT ?
      `;
      params = [SAMPLE_SIZE];
    } else {
      const placeholders = sortedDeckIds.map(() => "?").join(",");
      sql = `
        SELECT
          rl.rating,
          rl.old_stability,
          rl.new_stability
        FROM review_logs rl
        JOIN flashcards f ON rl.flashcard_id = f.id
        WHERE f.deck_id IN (${placeholders})
          AND rl.old_stability > 0
          AND rl.new_stability > 0
          AND rl.old_stability IS NOT NULL
          AND rl.new_stability IS NOT NULL
        ORDER BY rl.reviewed_at DESC, rl.flashcard_id ASC
        LIMIT ?
      `;
      params = [...sortedDeckIds, SAMPLE_SIZE];
    }

    const results = await this.db.querySql(sql, params);

    // Default fallback for users with little data
    const defaultProfile = {
      buttonDistribution: {
        again: 0.05,
        hard: 0.1,
        good: 0.75,
        easy: 0.1,
      },
      stabilityGrowthByRating: {
        1: 0.5, // Forgetting - stability drops ~50%
        2: 1.2, // Hard - modest growth
        3: 1.6, // Good - typical growth
        4: 2.2, // Easy - strong growth
      },
      sampleSize: 0,
      hasSufficientData: false,
    };

    if (results.length < MIN_SAMPLE_SIZE) {
      this.logger.debug(
        `[StatisticsService] Insufficient review data (${results.length} reviews), using default performance profile`
      );
      return defaultProfile;
    }

    // Calculate button distribution
    const buttonCounts: { [key: number]: number } = { 1: 0, 2: 0, 3: 0, 4: 0 };
    const stabilityRatios: { [key: number]: number[] } = {
      1: [],
      2: [],
      3: [],
      4: [],
    };

    results.forEach((row: SqlJsValue[]) => {
      const rating = row[0] as number;
      const oldStability = row[1] as number;
      const newStability = row[2] as number;

      if (rating >= 1 && rating <= 4) {
        buttonCounts[rating]++;

        // Calculate stability ratio
        if (
          oldStability > 0 &&
          newStability > 0 &&
          isFinite(newStability / oldStability)
        ) {
          const ratio = newStability / oldStability;
          // Filter outliers (ratio between 0.1 and 10.0)
          if (ratio >= 0.1 && ratio <= 10.0) {
            stabilityRatios[rating].push(ratio);
          }
        }
      }
    });

    const totalReviews = results.length;

    // Calculate percentages
    const buttonDistribution = {
      again: buttonCounts[1] / totalReviews,
      hard: buttonCounts[2] / totalReviews,
      good: buttonCounts[3] / totalReviews,
      easy: buttonCounts[4] / totalReviews,
    };

    // Calculate average stability growth by rating
    const stabilityGrowthByRating = {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
    };
    for (const rating of [1, 2, 3, 4] as const) {
      const ratios = stabilityRatios[rating];
      if (ratios.length >= 5) {
        const average = ratios.reduce((sum, r) => sum + r, 0) / ratios.length;
        stabilityGrowthByRating[rating] = average;
      } else {
        // Fallback to defaults
        stabilityGrowthByRating[rating] =
          defaultProfile.stabilityGrowthByRating[rating];
      }
    }

    this.logger.debug(
      `[StatisticsService] Calculated empirical performance profile from ${totalReviews} reviews:`,
      { buttonDistribution, stabilityGrowthByRating }
    );

    return {
      buttonDistribution,
      stabilityGrowthByRating,
      sampleSize: totalReviews,
      hasSufficientData: true,
    };
  }

  /**
   * Simulate maturity progression using high-fidelity FSRS-based simulation
   * - Uses empirical button distribution from review history
   * - Respects daily limits (newCardsPerDay, reviewCardsPerDay)
   * - Delegates all FSRS calculations to FSRS class (perfect algorithm fidelity)
   * - Defines maturity by stability (S >= 21 days), not interval
   */
  async simulateMaturityProgression(
    deckIds: string[],
    maxDays = 365,
    now: Date = new Date()
  ): Promise<MaturityProgressionResult> {
    // Reset rating counter for deterministic results
    this.ratingCounter = 0;

    const MATURITY_THRESHOLD_DAYS = MATURE_STABILITY_DAYS;

    if (!deckIds || deckIds.length === 0) {
      return {
        dailySnapshots: [],
        maintenanceLevel: null,
        equilibriumDetectedAt: null,
        totalCards: 0,
        empiricalLapseRate: 0,
        theoreticalMaintenanceLevel: null,
      };
    }

    // Yield immediately to allow UI to show loading state
    await yieldToUI();

    // Get all flashcards for the selected decks
    const allCards = [];
    for (const deckId of deckIds) {
      const cards = await this.db.getFlashcardsByDeck(deckId);
      allCards.push(...cards);
    }

    // Sort by card ID to ensure deterministic order
    allCards.sort((a, b) => a.id.localeCompare(b.id));

    if (allCards.length === 0) {
      return {
        dailySnapshots: [],
        maintenanceLevel: null,
        equilibriumDetectedAt: null,
        totalCards: 0,
        empiricalLapseRate: 0,
        theoreticalMaintenanceLevel: null,
      };
    }

    // Yield after database queries complete
    await yieldToUI();

    // Get deck configs for daily limits and FSRS settings
    let totalNewCardsPerDay = 0;
    let totalReviewCardsPerDay = 0;
    let avgRequestRetention = 0;
    let deckCount = 0;

    for (const deckId of deckIds) {
      const deck = await this.db.getDeckWithProfile(deckId);
      if (deck) {
        const config = deck.profile || DEFAULT_DECK_PROFILE;

        // Aggregate daily limits
        if (config.hasNewCardsLimitEnabled && config.newCardsPerDay > 0) {
          totalNewCardsPerDay += config.newCardsPerDay;
        } else {
          totalNewCardsPerDay = Infinity; // Unlimited
        }

        if (config.hasReviewCardsLimitEnabled && config.reviewCardsPerDay > 0) {
          totalReviewCardsPerDay += config.reviewCardsPerDay;
        } else {
          totalReviewCardsPerDay = Infinity; // Unlimited
        }

        avgRequestRetention += config.fsrs.requestRetention || 0.9;
        deckCount++;
      }
    }

    const requestRetention =
      deckCount > 0
        ? Math.round((avgRequestRetention / deckCount) * 10000) / 10000
        : 0.9;

    // If limits are infinite, infer realistic limits from review history
    if (
      totalNewCardsPerDay === Infinity ||
      totalReviewCardsPerDay === Infinity
    ) {
      // Query review history to calculate average reviews per day
      // Join with flashcards to filter by deck_id
      const sql = `
        SELECT COUNT(*) as total_reviews,
               MIN(DATE(rl.reviewed_at)) as first_review,
               MAX(DATE(rl.reviewed_at)) as last_review
        FROM review_logs rl
        INNER JOIN flashcards f ON rl.flashcard_id = f.id
        WHERE f.deck_id IN (${deckIds.map(() => "?").join(",")})
      `;

      const results = await this.db.querySql<{
        total_reviews: number;
        first_review: string | null;
        last_review: string | null;
      }>(sql, deckIds, { asObject: true });

      if (
        results.length > 0 &&
        results[0].first_review &&
        results[0].last_review
      ) {
        const totalReviews = results[0].total_reviews;
        const firstDate = new Date(results[0].first_review);
        const lastDate = new Date(results[0].last_review);
        const daysDiff = Math.max(
          1,
          (lastDate.getTime() - firstDate.getTime()) / 86400000
        );
        const avgReviewsPerDay = Math.round(totalReviews / daysDiff);

        // Only use inferred limits if there's meaningful review history (at least 7 days)
        if (daysDiff >= 7 && avgReviewsPerDay > 0) {
          // Use total historical pace as daily review pool (no arbitrary split)
          const dailyReviewPool = avgReviewsPerDay;

          // If deck limits are enabled and lower, respect them
          if (totalNewCardsPerDay === Infinity) {
            totalNewCardsPerDay = dailyReviewPool; // Can process up to full pool as new cards
          }
          if (totalReviewCardsPerDay === Infinity) {
            totalReviewCardsPerDay = dailyReviewPool; // Can process up to full pool as reviews
          }

          this.logger.debug(
            "[StatisticsService] Using historical daily pace as review pool:",
            {
              dailyReviewPool,
              avgReviewsPerDay,
              daysDiff,
              totalReviews,
            }
          );
        } else {
          // No meaningful review history - use conservative defaults to show realistic forecast
          // Default to 20 new cards/day and 200 review cards/day (typical user behavior)
          if (totalNewCardsPerDay === Infinity) {
            totalNewCardsPerDay = 20;
          }
          if (totalReviewCardsPerDay === Infinity) {
            totalReviewCardsPerDay = 200;
          }

          this.logger.debug(
            "[StatisticsService] No review history, using default limits:",
            {
              totalNewCardsPerDay,
              totalReviewCardsPerDay,
            }
          );
        }
      } else {
        // No review history at all - use conservative defaults
        if (totalNewCardsPerDay === Infinity) {
          totalNewCardsPerDay = 20;
        }
        if (totalReviewCardsPerDay === Infinity) {
          totalReviewCardsPerDay = 200;
        }

        this.logger.debug(
          "[StatisticsService] No review history, using default limits:",
          {
            totalNewCardsPerDay,
            totalReviewCardsPerDay,
          }
        );
      }
    }

    // Calculate empirical performance profile
    const performanceProfile =
      await this.calculateEmpiricalPerformanceProfile(deckIds);

    // Yield after profile calculation
    await yieldToUI();

    // Get total cards and empirical lapse rate
    const totalCards = allCards.length;
    const empiricalLapseRate = performanceProfile.buttonDistribution.again;

    // Get nextDayStartsAt from settings
    const nextDayStartsAt = this.settings.review.nextDayStartsAt || 4;

    const cardStates: SimulatedCardState[] = allCards.map((card) => {
      const dueMs = new Date(card.dueDate).getTime();
      const lastReviewedMs = card.lastReviewed
        ? new Date(card.lastReviewed).getTime()
        : dueMs - 86400000; // Default to 1 day before due if never reviewed

      return {
        id: card.id,
        deckId: card.deckId,
        state: card.state,
        stability: card.stability || 1,
        difficulty: card.difficulty || 5,
        dueDate: dueMs,
        lastReviewedDate: lastReviewedMs,
        repetitions: card.repetitions || 0,
        lapses: card.lapses || 0,
      };
    });

    const result: Array<{
      date: string;
      newCards: number;
      learningCards: number;
      matureCards: number;
    }> = [];

    // Track consecutive days without activity to detect true completion
    let consecutiveDaysWithoutActivity = 0;
    const MAX_IDLE_DAYS = 7;

    // Equilibrium detection variables
    const EQUILIBRIUM_WINDOW_DAYS = 14; // Rolling window for variance check
    const EQUILIBRIUM_VARIANCE_THRESHOLD = 0.01; // 1% of total cards
    let equilibriumDetected = false;
    let equilibriumDay: number | null = null;
    let equilibriumMaintenanceLevel: number | null = null;
    const learningCountWindow: number[] = []; // Sliding window of last 14 days' learning counts
    let consecutiveDaysStable = 0; // Count of days variance is below threshold

    // Create FSRS instance (use first deck's config or average settings)
    const firstDeck = await this.db.getDeckWithProfile(deckIds[0]);
    const firstConfig = firstDeck?.profile || DEFAULT_DECK_PROFILE;

    const fsrs = new FSRS({
      requestRetention,
      profile: firstConfig.fsrs.profile || "STANDARD",
      nextDayStartsAt,
    });

    // Yield before starting the main simulation loop
    await yieldToUI();

    // For each day in the future, simulate reviews
    for (let day = 0; day < maxDays; day++) {
      // Calendar days, not 24h steps: across a clock change two steps can share a day.
      const currentDate = addCalendarDays(now, day);
      const currentDayMs = currentDate.getTime();
      const dateKey = toLocalDateString(currentDate);

      // Separate new cards from review cards
      const newCardsDue = cardStates.filter(
        (card) => card.state === "new" && card.dueDate <= currentDayMs
      );
      const reviewCardsDue = cardStates.filter(
        (card) => card.state === "review" && card.dueDate <= currentDayMs
      );

      // Sort by due date (earliest first) with card ID as stable tiebreaker
      newCardsDue.sort((a, b) => {
        const dateDiff = a.dueDate - b.dueDate;
        return dateDiff !== 0 ? dateDiff : a.id.localeCompare(b.id);
      });
      reviewCardsDue.sort((a, b) => {
        const dateDiff = a.dueDate - b.dueDate;
        return dateDiff !== 0 ? dateDiff : a.id.localeCompare(b.id);
      });

      // Calculate daily capacity
      let remainingCapacity = totalReviewCardsPerDay; // This is now dailyReviewPool from Fix 5

      // Priority 1: Process due review cards (sorted by earliest due first)
      const reviewCardsToProcess =
        remainingCapacity === Infinity
          ? reviewCardsDue
          : reviewCardsDue.slice(
              0,
              Math.min(reviewCardsDue.length, remainingCapacity)
            );

      // Deduct processed reviews from capacity
      if (remainingCapacity !== Infinity) {
        remainingCapacity -= reviewCardsToProcess.length;
      }

      // Priority 2: Process new cards with remaining capacity
      const newCardsToProcess =
        remainingCapacity === Infinity || totalNewCardsPerDay === Infinity
          ? newCardsDue.slice(
              0,
              Math.min(
                newCardsDue.length,
                totalNewCardsPerDay === Infinity
                  ? Infinity
                  : totalNewCardsPerDay
              )
            )
          : newCardsDue.slice(
              0,
              Math.min(
                newCardsDue.length,
                Math.min(remainingCapacity, totalNewCardsPerDay)
              )
            );

      let processedCards = 0;

      // Process review cards FIRST (priority)
      for (const cardState of reviewCardsToProcess) {
        processedCards++;

        // Simulate a rating based on empirical distribution
        const ratingNum = this.selectRatingFromDistribution(
          performanceProfile.buttonDistribution
        );
        const ratingLabel = this.ratingNumberToLabel(ratingNum);

        // Convert SimulatedCardState to Flashcard-like object for FSRS
        const cardAsFlashcard: Partial<Flashcard> = {
          id: cardState.id,
          deckId: cardState.deckId,
          state: "review",
          stability: cardState.stability,
          difficulty: cardState.difficulty,
          repetitions: cardState.repetitions,
          lapses: cardState.lapses,
          lastReviewed: new Date(cardState.lastReviewedDate).toISOString(),
          dueDate: new Date(cardState.dueDate).toISOString(),
          interval: 0,
          // Other fields not used by FSRS
          front: "",
          back: "",
          created: "",
          modified: "",
        };

        // Use FSRS to calculate the outcome for this rating
        const schedulingInfo = fsrs.getSchedulingInfo(
          cardAsFlashcard as Flashcard,
          currentDate
        );
        const outcome = schedulingInfo[ratingLabel];

        // Update card state from FSRS outcome
        cardState.stability = outcome.stability;
        cardState.difficulty = outcome.difficulty;
        cardState.repetitions = outcome.repetitions;
        cardState.dueDate = new Date(outcome.dueDate).getTime();
        cardState.lastReviewedDate = currentDayMs;

        if (ratingNum === 1) {
          cardState.lapses++;
        }
      }

      // Process new cards SECOND (with remaining capacity)
      for (const cardState of newCardsToProcess) {
        processedCards++;

        // Simulate a rating based on empirical distribution
        const ratingNum = this.selectRatingFromDistribution(
          performanceProfile.buttonDistribution
        );
        const ratingLabel = this.ratingNumberToLabel(ratingNum);

        // Convert SimulatedCardState to Flashcard-like object for FSRS
        const cardAsFlashcard: Partial<Flashcard> = {
          id: cardState.id,
          deckId: cardState.deckId,
          state: "new",
          stability: cardState.stability,
          difficulty: cardState.difficulty,
          repetitions: cardState.repetitions,
          lapses: cardState.lapses,
          lastReviewed: new Date(cardState.lastReviewedDate).toISOString(),
          dueDate: new Date(cardState.dueDate).toISOString(),
          interval: 0,
          // Other fields not used by FSRS
          front: "",
          back: "",
          created: "",
          modified: "",
        };

        // Use FSRS to calculate the outcome for this rating
        const schedulingInfo = fsrs.getSchedulingInfo(
          cardAsFlashcard as Flashcard,
          currentDate
        );
        const outcome = schedulingInfo[ratingLabel];

        // Update card state from FSRS outcome
        cardState.state = "review";
        cardState.stability = outcome.stability;
        cardState.difficulty = outcome.difficulty;
        cardState.repetitions = outcome.repetitions;
        cardState.dueDate = new Date(outcome.dueDate).getTime();
        cardState.lastReviewedDate = currentDayMs;

        if (ratingNum === 1) {
          cardState.lapses++;
        }
      }

      // Classify cards by stability (not interval)
      let newCount = 0;
      let learningCount = 0;
      let matureCount = 0;

      for (const cardState of cardStates) {
        if (cardState.state === "new") {
          newCount++;
        } else if (cardState.stability < MATURITY_THRESHOLD_DAYS) {
          learningCount++;
        } else {
          matureCount++;
        }
      }

      result.push({
        date: dateKey,
        newCards: newCount,
        learningCards: learningCount,
        matureCards: matureCount,
      });

      // Equilibrium detection (only start after all new cards are introduced)
      if (newCount === 0 && !equilibriumDetected) {
        // Add current learning count to window
        learningCountWindow.push(learningCount);

        // Keep only last EQUILIBRIUM_WINDOW_DAYS values
        if (learningCountWindow.length > EQUILIBRIUM_WINDOW_DAYS) {
          learningCountWindow.shift();
        }

        // Check if we have a full window
        if (learningCountWindow.length === EQUILIBRIUM_WINDOW_DAYS) {
          // Calculate variance of learning count over window
          const mean =
            learningCountWindow.reduce((sum, val) => sum + val, 0) /
            EQUILIBRIUM_WINDOW_DAYS;
          const variance =
            learningCountWindow.reduce(
              (sum, val) => sum + Math.pow(val - mean, 2),
              0
            ) / EQUILIBRIUM_WINDOW_DAYS;
          const stdDev = Math.sqrt(variance);

          // Check if variance is below threshold (1% of total cards)
          const varianceThreshold = totalCards * EQUILIBRIUM_VARIANCE_THRESHOLD;

          if (stdDev < varianceThreshold) {
            consecutiveDaysStable++;

            // Detect equilibrium after 14 consecutive stable days
            if (
              consecutiveDaysStable >= EQUILIBRIUM_WINDOW_DAYS &&
              !equilibriumDetected
            ) {
              equilibriumDetected = true;
              equilibriumDay = day;
              equilibriumMaintenanceLevel = (mean / totalCards) * 100; // Convert to percentage

              this.logger.debug(
                `[simulateMaturityProgression] Equilibrium detected at day ${day}: ` +
                  `Maintenance level = ${equilibriumMaintenanceLevel.toFixed(2)}% ` +
                  `(~${Math.round(mean)} cards, stdDev=${stdDev.toFixed(1)})`
              );
            }
          } else {
            // Variance exceeded threshold, reset stable counter
            consecutiveDaysStable = 0;
            learningCountWindow.length = 0;
          }
        }
      }

      // Debug logging every 30 days to track progress
      if (day % 30 === 0) {
        this.logger.debug(
          `[simulateMaturityProgression] Day ${day}: ${newCount} new, ${learningCount} learning, ${matureCount} mature. ` +
            `Processed: ${processedCards} cards (${reviewCardsToProcess.length} review, ${newCardsToProcess.length} new). ` +
            `Capacity: ${remainingCapacity === Infinity ? "unlimited" : remainingCapacity} remaining`
        );

        // Log stability distribution for learning cards
        const learningCards = cardStates.filter(
          (c) => c.state !== "new" && c.stability < MATURITY_THRESHOLD_DAYS
        );
        if (learningCards.length > 0) {
          const stabilities = learningCards
            .map((c) => c.stability)
            .sort((a, b) => a - b);
          const median = stabilities[Math.floor(stabilities.length / 2)];
          const min = stabilities[0];
          const max = stabilities[stabilities.length - 1];

          // NEW: Also log elapsed time distribution to verify Fix 3 is working
          const elapsedTimes = learningCards.map(
            (c) => (currentDayMs - c.lastReviewedDate) / 86400000
          );
          const avgElapsed =
            elapsedTimes.reduce((sum, e) => sum + e, 0) / elapsedTimes.length;

          this.logger.debug(
            `  Learning cards stability: min=${min.toFixed(1)}, median=${median.toFixed(1)}, max=${max.toFixed(1)}. ` +
              `Avg elapsed: ${avgElapsed.toFixed(1)} days`
          );

          // Log how many learning cards are due in the next 7 days
          const upcomingDueCounts: number[] = [];
          for (let futureDay = 0; futureDay < 7; futureDay++) {
            const futureDayMs = currentDayMs + futureDay * 86400000;
            const dueCount = learningCards.filter(
              (c) => c.dueDate <= futureDayMs
            ).length;
            upcomingDueCounts.push(dueCount);
          }
          this.logger.debug(
            `  Learning cards due next 7 days: [${upcomingDueCounts.join(", ")}]`
          );
        }
      }

      // Track activity for early exit logic
      if (processedCards > 0) {
        consecutiveDaysWithoutActivity = 0;
      } else {
        consecutiveDaysWithoutActivity++;
      }

      // Early exit conditions:
      // 1. Original: All cards mature and 7+ idle days
      // 2. New: Equilibrium detected and 14 days have passed since detection
      if (
        (newCount === 0 &&
          learningCount === 0 &&
          consecutiveDaysWithoutActivity > MAX_IDLE_DAYS) ||
        (equilibriumDetected &&
          equilibriumDay !== null &&
          day - equilibriumDay >= EQUILIBRIUM_WINDOW_DAYS)
      ) {
        if (equilibriumDetected) {
          this.logger.debug(
            `[simulateMaturityProgression] Early exit after equilibrium: day ${day} ` +
              `(${day - equilibriumDay!} days after detection at day ${equilibriumDay})`
          );
        }
        break;
      }

      // Yield to UI every 5 days to prevent blocking the main thread
      // This is critical for long simulations (up to 1825 days for 5 year forecasts)
      if (day > 0 && day % 5 === 0) {
        await yieldToUI();
      }
    }

    // Define Stable Target Constants for a 90% Retention User
    const TARGET_LAPSE_RATE = 0.1; // 90% Retention target
    const IDEAL_RESIDENCY = 24; // Days to reach S >= 21
    const MATURE_DECK_INTERVAL = 30; // Target average interval for a healthy deck

    // Calculate the Steady-State Population Floor for a Mature Deck
    // Logic: (Daily Influx * Residency) / Total Cards
    const theoreticalStandardCardFloor =
      ((TARGET_LAPSE_RATE * IDEAL_RESIDENCY) / MATURE_DECK_INTERVAL) * 100;

    // Return enhanced result structure
    return {
      dailySnapshots: result,
      maintenanceLevel: equilibriumMaintenanceLevel,
      equilibriumDetectedAt: equilibriumDay,
      totalCards: cardStates.length,
      empiricalLapseRate,
      theoreticalMaintenanceLevel: theoreticalStandardCardFloor,
    };
  }

  private ratingCounter = 0; // Counter for deterministic rating selection

  /**
   * Select a rating based on empirical button distribution (deterministic)
   * Uses round-robin distribution based on percentages
   */
  private selectRatingFromDistribution(distribution: {
    again: number;
    hard: number;
    good: number;
    easy: number;
  }): number {
    // Convert percentages to integer counts out of 100
    // This gives us deterministic round-robin behavior
    const againCount = Math.round(distribution.again * 100);
    const hardCount = Math.round(distribution.hard * 100);
    const goodCount = Math.round(distribution.good * 100);
    // Easy gets the remainder to ensure total = 100

    const position = this.ratingCounter % 100;
    this.ratingCounter++;

    let cumulative = 0;
    if (position < (cumulative += againCount)) return 1;
    if (position < (cumulative += hardCount)) return 2;
    if (position < (cumulative += goodCount)) return 3;
    return 4; // Easy
  }

  /**
   * Convert rating number (1-4) to rating label for FSRS
   */
  private ratingNumberToLabel(rating: number): RatingLabel {
    const labelMap: { [key: number]: RatingLabel } = {
      1: "again",
      2: "hard",
      3: "good",
      4: "easy",
    };
    return labelMap[rating] || "good";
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

  /** The trained weight set the TRAINED profile uses, if there is a usable one. */
  private async activeTrainedWeights(): Promise<number[] | undefined> {
    const set = await this.db.getActiveTrainedWeightSet();
    return set && validateFSRSWeights(set.weights) ? set.weights : undefined;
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
