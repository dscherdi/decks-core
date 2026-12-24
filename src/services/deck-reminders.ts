import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { DecksSettings } from "../settings";
import { groupDayCounts, newCardLimit } from "../utils/daily-limits";
import { studyDayKey, studyDayStart, studyDayStartAfter } from "../utils/date-utils";
import { findScope, type ScopeKind } from "../utils/stats-scope";
import { loadDeckOpenCountsAt } from "./DeckNumbers";
import { NO_CARDS, type DayCards } from "./goal-days";
import { ASSUMED_SECONDS, daysBetween, lateBefore } from "./goal-planner";
import { goalDeckIds, goalProgress, lastStudyDay, loadGoalEntriesOf, type GoalDayPlan, type GoalEntry } from "./goal-progress";
import { StatisticsService } from "./StatisticsService";
import { loadStudyGoals, type StudyGoal } from "./study-goal";

/** Cards one batch holds: at least, and after days without a review. */
export const MIN_BATCH = 5;
export const RETURN_BATCH = 10;
/** Minutes one batch takes at most, unless its reminder says otherwise. */
export const BATCH_MINUTES = 10;
/** New cards on the day a deck is started, when there is no pace to follow yet. */
export const FIRST_NEW_CARDS = 10;
/** Days the recent pace and the seconds a card takes are read from. */
const PACE_DAYS = 30;
/** Answers a new card takes on its first day, where there is no history to read it from. */
const FIRST_ANSWERS = 2;

/** Cards to study: due ones and new ones, as a session's own numbers take them. */
export interface CardPart {
  reviews: number;
  newCards: number;
}

export function partSize(part: CardPart): number {
  return part.reviews + part.newCards;
}

/** Seconds a reviewed card and a new one take on a day, their repeats that day included. */
export interface CardPace {
  secondsPerReviewCard: number;
  secondsPerNewCard: number;
}

export interface BatchPace extends CardPace {
  /** Minutes one batch takes at most. */
  batchMinutes: number;
}

export function partMinutes(part: CardPart, pace: CardPace): number {
  return (part.reviews * pace.secondsPerReviewCard + part.newCards * pace.secondsPerNewCard) / 60;
}

/** Cards of what is left, due ones first, that fit into the minutes of one batch. */
function batchLimit(left: CardPart, pace: BatchPace): number {
  const seconds = pace.batchMinutes * 60;
  const reviews = Math.min(left.reviews, Math.floor(seconds / pace.secondsPerReviewCard));
  const fresh = reviews < left.reviews ? 0 : Math.floor((seconds - reviews * pace.secondsPerReviewCard) / pace.secondsPerNewCard);
  return Math.max(1, reviews + Math.min(left.newCards, fresh));
}

/** Cards that fit into one batch, taken from what is left and in the same mix beyond it; null when nothing is left. */
export function cardsPerBatch(left: CardPart, pace: BatchPace): number | null {
  const total = partSize(left);
  if (total === 0) return null;
  const minutes = partMinutes(left, pace);
  return minutes > pace.batchMinutes ? batchLimit(left, pace) : Math.floor((total * pace.batchMinutes) / minutes);
}

/** The next of `times` batches of what is left, due cards before new ones; a rest too small for its own batch goes along. */
export function takeBatch(left: CardPart, times: number, pace: BatchPace, most = Infinity): CardPart {
  const total = partSize(left);
  const limit = Math.min(most, total, batchLimit(left, pace));
  const share = Math.min(limit, Math.max(MIN_BATCH, Math.ceil(total / Math.max(1, times))));
  const size = limit === total && total - share < MIN_BATCH ? total : share;
  const reviews = Math.min(left.reviews, size);
  return { reviews, newCards: size - reviews };
}

/** What is left as batches for each of `times`, every one done before the next. */
export function shareBatches(left: CardPart, times: number, pace: BatchPace): CardPart[] {
  let rest = left;
  return Array.from({ length: Math.max(0, times) }, (_, i) => {
    const batch = takeBatch(rest, times - i, pace);
    rest = { reviews: rest.reviews - batch.reviews, newCards: rest.newCards - batch.newCards };
    return batch;
  });
}

/** Whether batches at `times` can take all of what is left. */
export function batchesCover(left: CardPart, times: number, pace: BatchPace): boolean {
  return shareBatches(left, times, pace).reduce((sum, batch) => sum + partSize(batch), 0) === partSize(left);
}

/** What a deck, folder, tag or package brings to a reminder. */
export interface ReminderScope extends BatchPace {
  scope: string;
  name: string;
  kind: ScopeKind;
  deckIds: string[];
  /** Its goal while the date is ahead, and the plan last worked out for it. */
  goal: GoalEntry | null;
  plan: GoalDayPlan | null;
  /** The weekdays its goal is studied on, a passed goal's included; null without one. */
  goalDays: readonly number[] | null;
  /** Different cards studied today. */
  doneToday: number;
  learnedToday: number;
  /** The last study day with a review, today included; null when there was none since `since`. */
  lastStudied: string | null;
  /** Whether any card was studied before today. */
  started: boolean;
}

export interface ReminderScopeOptions {
  /** Goals to go by in place of the stored ones, such as one being set. */
  goals?: readonly StudyGoal[];
  /** The kept plans of goals, by scope. */
  plans?: ReadonlyMap<string, GoalDayPlan>;
  now?: Date;
}

/** What reminders are set for, as it stands now; scopes that hold no cards to review are left out. */
export async function loadReminderScopes(
  db: IDatabaseService,
  settings: DecksSettings,
  wanted: readonly { scope: string; since: string; minutes?: number }[],
  options: ReminderScopeOptions = {}
): Promise<ReminderScope[]> {
  if (wanted.length === 0) return [];
  const now = options.now ?? new Date();
  const rollover = settings.review.nextDayStartsAt;
  const today = studyDayKey(now, rollover);
  const plans = options.plans ?? new Map<string, GoalDayPlan>();
  const scopes = new Set(wanted.map((want) => want.scope));
  const goals = (options.goals ?? (await loadStudyGoals(db))).filter((goal) => scopes.has(goal.scope));
  const [decks, tree, entries, studied, started, timed] = await Promise.all([
    db.getAllDecksWithProfiles(),
    new StatisticsService(db, settings).getScopeTree({ counts: false }),
    loadGoalEntriesOf(db, settings, goals, plans, now),
    db.getDailyReviewCountsBatch(rollover),
    db.querySql<{ deck_id: string; n: number }>(
      "SELECT deck_id, COUNT(*) AS n FROM flashcards WHERE state <> 'new' GROUP BY deck_id",
      [],
      { asObject: true }
    ),
    db.querySql<{ deck_id: string; n: number; ms: number }>(
      `SELECT f.deck_id AS deck_id, COUNT(DISTINCT rl.flashcard_id || substr(rl.reviewed_at, 1, 10)) AS n, SUM(rl.time_elapsed_ms) AS ms
       FROM review_logs rl JOIN flashcards f ON f.id = rl.flashcard_id
       WHERE rl.reviewed_at >= ? AND rl.time_elapsed_ms > 0 GROUP BY f.deck_id`,
      [new Date(now.getTime() - PACE_DAYS * 86400000).toISOString()],
      { asObject: true }
    ),
  ]);
  const entryOf = new Map(entries.filter((entry) => entry.day !== "passed").map((entry) => [entry.goal.scope, entry]));
  const studiedOf = new Map(studied.map((row) => [row.deckId, row]));
  const startedOf = new Map(started.map((row) => [row.deck_id, row.n]));
  const daysOf = new Map(goals.map((goal) => [goal.scope, goal.studyDays]));

  const out: ReminderScope[] = [];
  for (const { scope, since, minutes } of wanted) {
    const node = findScope(tree, scope);
    const deckIds = node ? goalDeckIds(node.deckIds, decks) : [];
    if (!node || deckIds.length === 0) continue;
    const inScope = new Set(deckIds);
    let learnedToday = 0;
    let doneToday = 0;
    for (const id of deckIds) {
      learnedToday += studiedOf.get(id)?.newCount ?? 0;
      doneToday += (studiedOf.get(id)?.newCount ?? 0) + (studiedOf.get(id)?.reviewCount ?? 0);
    }
    let cards = 0;
    let ms = 0;
    for (const row of timed) {
      if (!inScope.has(row.deck_id)) continue;
      cards += row.n;
      ms += row.ms;
    }
    const goal = entryOf.get(scope) ?? null;
    const plan = (goal && plans.get(scope)) ?? null;
    const recent = cards > 0 ? ms / cards / 1000 : ASSUMED_SECONDS * FIRST_ANSWERS;
    out.push({
      scope,
      name: node.name,
      kind: node.kind,
      deckIds,
      goal,
      plan,
      goalDays: daysOf.get(scope) ?? null,
      doneToday,
      learnedToday,
      lastStudied:
        doneToday > 0 ? today : await lastStudyDay(db, deckIds, new Date(since), studyDayStart(now, rollover), rollover),
      started: deckIds.reduce((sum, id) => sum + (startedOf.get(id) ?? 0), 0) > learnedToday,
      secondsPerReviewCard: plan?.secondsPerReviewCard ?? recent,
      secondsPerNewCard: plan?.secondsPerNewCard ?? recent,
      batchMinutes: minutes ?? BATCH_MINUTES,
    });
  }
  return out;
}

/** The goal's part of `day`, when nothing is studied before then and these cards are open. */
function goalPartOn(
  entry: GoalEntry,
  plan: GoalDayPlan | null,
  day: string,
  setOn: string,
  studied: DayCards,
  open: { due: number; late: number; fresh: number }
): CardPart {
  const counts = {
    total: entry.total,
    seen: entry.seen,
    studied,
    done: 0,
    due: Math.max(0, open.due - open.late),
    late: Math.min(open.due, open.late),
    onLevel: entry.onLevel,
    levelShare: entry.levelShare,
    lastStudied: null,
    dueBy: [],
  };
  const { due, late, newLeft } = goalProgress(entry.goal, counts, day, setOn, plan);
  return { reviews: due + late, newCards: Math.min(newLeft, open.fresh) };
}

interface LearnedRow {
  deck_id: string;
  n: number;
  first: string;
}

/**
 * New cards a day for a scope without a goal: what it took on before today, spread over the days since the first of
 * them. Today is left out, so the number holds while its batches are studied.
 */
function newCardsPerDay(
  scope: ReminderScope,
  learned: readonly LearnedRow[],
  limitOf: (deckId: string) => number,
  dayOf: (iso: string) => string,
  today: string
): number {
  const own = learned.filter((row) => scope.deckIds.includes(row.deck_id));
  if (own.length === 0) return scope.started ? scope.learnedToday : Math.max(FIRST_NEW_CARDS, scope.learnedToday);
  const first = own.reduce((min, row) => (row.first < min ? row.first : min), own[0].first);
  const days = Math.max(1, daysBetween(dayOf(first), today));
  return Math.ceil(own.reduce((sum, row) => sum + Math.min(row.n / days, limitOf(row.deck_id)), 0) - 1e-9);
}

/**
 * What each scope has left to study at each instant, if nothing is studied before it: a goal's part of that day,
 * or without one the due cards and new ones at the recent pace, both within the daily limits.
 */
export async function loadReminderParts(
  db: IDatabaseService,
  settings: DecksSettings,
  scopes: readonly ReminderScope[],
  at: readonly Date[],
  now: Date = new Date()
): Promise<CardPart[][]> {
  if (scopes.length === 0 || at.length === 0) return scopes.map(() => []);
  const rollover = settings.review.nextDayStartsAt;
  const today = studyDayKey(now, rollover);
  const days = at.map((instant) => studyDayKey(instant, rollover));
  // A goal's late cards are those due before its own cutoff on that day, read as one more instant.
  const cutoffs = scopes.map(({ goal }) =>
    at.map((instant, i) => (goal ? studyDayStartAfter(instant, rollover, lateBefore(goal.goal.studyDays, days[i])) : null))
  );
  // Counts are read at rising instants, whatever order they were asked for in.
  const instants = [...at, ...cutoffs.flat().filter((cutoff): cutoff is Date => cutoff !== null)];
  const order = [...new Set(instants.map((instant) => instant.toISOString()))].sort();
  const step = new Map(order.map((iso, position) => [iso, position]));
  const [open, decks, studied, learned, studiedAll] = await Promise.all([
    loadDeckOpenCountsAt(db, order),
    db.getAllDecksWithProfiles(),
    db.getDailyReviewCountsBatch(rollover),
    db.querySql<LearnedRow>(
      `SELECT f.deck_id AS deck_id, COUNT(*) AS n, MIN(rl.reviewed_at) AS first
       FROM review_logs rl JOIN flashcards f ON f.id = rl.flashcard_id
       WHERE rl.old_state = 'new' AND rl.reviewed_at >= ? AND rl.reviewed_at < ? GROUP BY f.deck_id`,
      [studyDayStartAfter(now, rollover, -PACE_DAYS).toISOString(), studyDayStart(now, rollover).toISOString()],
      { asObject: true }
    ),
    db.countCardsStudiedTodayAllDecks(rollover),
  ]);
  const profiles = new Map(decks.map((deck) => [deck.id, deck.profile]));
  const studiedToday = new Map(studied.map((row) => [row.deckId, row]));
  const dayOf = (iso: string): string => studyDayKey(new Date(iso), rollover);
  const limitOf = (deckId: string): number => {
    const profile = profiles.get(deckId);
    return profile ? newCardLimit(profile) : Infinity;
  };
  const cap = settings.review.hasGlobalReviewCap && settings.review.globalReviewCapAmount > 0 ? settings.review.globalReviewCapAmount : Infinity;

  return scopes.map((scope, index) => {
    const perDay = newCardsPerDay(scope, learned, limitOf, dayOf, today);
    return days.map((day, i): CardPart => {
      const now = step.get(at[i].toISOString()) ?? 0;
      const raw = new Map(
        scope.deckIds.map((id) => [id, { dueCount: open.get(id)?.due[now] ?? 0, newCount: open.get(id)?.fresh[now] ?? 0 }])
      );
      const isToday = day === today;
      const { goal } = scope;
      const cutoff = cutoffs[index][i];
      if (goal && cutoff && daysBetween(day, goal.date) >= 0) {
        const all = [...raw.values()];
        const passed = step.get(cutoff.toISOString()) ?? 0;
        return goalPartOn(goal, scope.plan, day, studyDayKey(new Date(goal.goal.modified), rollover), isToday ? goal.studied : NO_CARDS, {
          due: all.reduce((sum, counts) => sum + counts.dueCount, 0),
          late: scope.deckIds.reduce((sum, id) => sum + (open.get(id)?.due[passed] ?? 0), 0),
          fresh: all.reduce((sum, counts) => sum + counts.newCount, 0),
        });
      }
      const offered = groupDayCounts({ deckIds: scope.deckIds }, raw, profiles, isToday ? studiedToday : new Map());
      const capLeft = Math.max(0, cap - (isToday ? studiedAll : 0));
      const reviews = Math.min(offered.dueCount, capLeft);
      const newCards = Math.min(offered.newCount, Math.max(0, perDay - (isToday ? scope.learnedToday : 0)), capLeft - reviews);
      return { reviews, newCards };
    });
  });
}
