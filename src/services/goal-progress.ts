import type { IDatabaseService } from "../database/DatabaseService.interface";
import { NOT_ARCHIVED } from "../database/schemas";
import type { DeckWithProfile } from "../database/types";
import type { DecksSettings } from "../settings";
import { studyDayKey, studyDayStart, studyDayStartAfter } from "../utils/date-utils";
import { scopeTrail, type ScopeKind } from "../utils/stats-scope";
import { forecastBounds, loadDeckForecasts, loadDeckLateCounts } from "./DeckNumbers";
import { dateAfter, daysBetween, goalNeed, goalPace, weekdayOf, type SolvedGoal } from "./goal-planner";
import type { SessionOptions } from "./Scheduler";
import { StatisticsService } from "./StatisticsService";
import { loadStudyGoals, type StudyGoal } from "./study-goal";
import { isUntagged } from "./untagged-decks";

/** What the day's simulation of a goal found, kept so the deck list need not simulate again. */
export interface GoalDayPlan {
  /** New cards a study day within the goal's time. */
  pace: number;
  /** Cards still unseen on the date at that pace. */
  unseen: number;
  /** Minutes an average study day takes to reach every card. */
  minutesForAll: number;
  secondsPerCard: number;
  /** Share of the goal's cards expected to be remembered on the date, from 0 to 1. */
  remembered: number;
}

export function goalDayPlan(solved: SolvedGoal): GoalDayPlan {
  return {
    pace: solved.plan.newPerDay,
    unseen: solved.plan.cards - solved.plan.seen,
    minutesForAll: solved.full.averageMinutes,
    secondsPerCard: solved.plan.secondsPerCard,
    remembered: solved.plan.cards > 0 ? solved.plan.remembered / solved.plan.cards : 0,
  };
}

/** A goal's cards as they stand now. */
export interface GoalCounts {
  total: number;
  /** Reviewed at least once, today's included. */
  seen: number;
  learnedToday: number;
  studiedToday: boolean;
  /** Different cards answered today that are not due again yet. */
  done: number;
  /** Cards due now, the late ones apart. */
  due: number;
  late: number;
  /** The last day before today with a review, as `YYYY-MM-DD`; null when none since the goal was set. */
  lastStudied: string | null;
  /** Cards due by the end of each day from today, those before it included. */
  dueBy: readonly number[];
}

export interface GoalProgress {
  /** Days until the date; negative once it has passed. */
  daysLeft: number;
  total: number;
  /** Cards the goal is about, and how many of them are seen. */
  cards: number;
  seen: number;
  /** New cards on a study day now, and what is left of them today. */
  newPerDay: number;
  newLeft: number;
  due: number;
  late: number;
  studiedToday: boolean;
  /** Cards done today, out of these and what is left of today's part. */
  done: number;
  today: number;
  /** Today's part still open, done, not due today, or the date is over. */
  day: "open" | "done" | "off" | "passed";
  status: "onTrack" | "missed" | "tooLittleTime";
  /** Study days without a review since the last one, and the pace before them. */
  missed: number;
  paceBefore: number;
  /** Cards left unseen, and the minutes a day that would reach them all, when time is too little. */
  unseen: number;
  minutesForAll: number;
  /** Minutes today's part still takes; null before the goal was simulated. */
  minutes: number | null;
  /** Share of the cards expected to be remembered on the date; null before the goal was simulated. */
  remembered: number | null;
  /** The same if nothing more were studied; null until it was worked out. */
  kept: number | null;
  next: { days: number; newCards: number; due: number } | null;
}

/** Study days after `from` and before `to`. */
function studyDaysInside(goal: StudyGoal, from: string, to: string): number {
  let count = 0;
  for (let day = 1; day < daysBetween(from, to); day++) {
    if (goal.studyDays.includes(weekdayOf(dateAfter(from, day)))) count++;
  }
  return count;
}

/** Where a goal stands today; `setOn` is the study day it was last set or changed on. */
export function goalProgress(
  goal: StudyGoal,
  counts: GoalCounts,
  today: string,
  setOn: string,
  plan: GoalDayPlan | null = null
): GoalProgress {
  const daysLeft = daysBetween(today, goal.targetDate);
  const { cards, need } = goalNeed(goal, counts);
  const needed = goalPace(goal, { ...counts, today });
  const capped = goal.minutes !== null && plan !== null && plan.pace < needed;
  const newPerDay = capped ? plan.pace : needed;
  const studyDay = daysLeft >= 0 && (daysLeft === 0 || goal.studyDays.includes(weekdayOf(today)));
  const newLeft = studyDay ? Math.max(0, Math.min(need, newPerDay) - counts.learnedToday) : 0;
  const open = newLeft + counts.due + counts.late > 0;
  const day = daysLeft < 0 ? "passed" : !studyDay ? "off" : open ? "open" : "done";

  const since = counts.lastStudied !== null && counts.lastStudied > setOn ? counts.lastStudied : setOn;
  const missed = day === "passed" || (day === "done" && counts.studiedToday) ? 0 : studyDaysInside(goal, since, today);
  let paceBefore = newPerDay;
  if (missed > 0) {
    let first = dateAfter(since, 1);
    while (!goal.studyDays.includes(weekdayOf(first))) first = dateAfter(first, 1);
    paceBefore = goalPace(goal, { today: first, total: counts.total, seen: counts.seen - counts.learnedToday, learnedToday: 0 });
  }

  let next: GoalProgress["next"] = null;
  for (let ahead = 1; ahead < Math.min(daysLeft, counts.dueBy.length); ahead++) {
    const date = dateAfter(today, ahead);
    if (!goal.studyDays.includes(weekdayOf(date))) continue;
    const pace = goalPace(goal, { today: date, total: counts.total, seen: counts.seen, learnedToday: 0 });
    const left = Math.max(0, cards - counts.seen);
    next = { days: ahead, newCards: Math.min(left, capped ? plan.pace : pace), due: counts.dueBy[ahead] };
    break;
  }
  return {
    daysLeft,
    total: counts.total,
    cards,
    seen: Math.min(cards, counts.seen),
    newPerDay,
    newLeft,
    due: counts.due,
    late: counts.late,
    studiedToday: counts.studiedToday,
    done: counts.done,
    today: counts.done + (studyDay ? newLeft + counts.due + counts.late : 0),
    day,
    status: capped && plan.unseen > 0 ? "tooLittleTime" : missed > 0 ? "missed" : "onTrack",
    missed,
    paceBefore,
    unseen: capped ? plan.unseen : 0,
    minutesForAll: plan?.minutesForAll ?? 0,
    minutes: plan ? ((newLeft + counts.due + counts.late) * plan.secondsPerCard) / 60 : null,
    remembered: plan?.remembered ?? null,
    kept: null,
    next,
  };
}

/** What a goal's button starts: today's part, or the next study day's new cards once it is done; null with nothing to start. */
export function goalSession(entry: GoalProgress): Required<Pick<SessionOptions, "newCards" | "reviews">> | null {
  if (entry.day === "passed") return null;
  const newCards = entry.day === "open" ? entry.newLeft : (entry.next?.newCards ?? 0);
  const reviews = entry.due + entry.late;
  return newCards + reviews > 0 ? { newCards, reviews } : null;
}

/** How much of a goal's day is done, from 0 to 1; of all its cards once the date has passed. */
export function goalShare(entry: GoalProgress): number {
  if (entry.day === "passed") return entry.cards > 0 ? entry.seen / entry.cards : 0;
  if (entry.day === "off") return 0;
  return entry.day === "done" ? 1 : entry.done / entry.today;
}

/** A set goal with what it covers and where it stands. */
export interface GoalEntry extends GoalProgress {
  goal: StudyGoal;
  name: string;
  kind: ScopeKind;
  /** The library course a goal's single deck belongs to. */
  course: string | null;
  deckIds: string[];
  /** Today's cards by deck, so goals that share a deck can be added up. */
  decksToday: readonly { id: string; done: number; due: number }[];
}

/** Today's part of every goal together. */
export interface GoalsToday {
  done: number;
  today: number;
  /** Minutes still to go; null while a goal with something left was not simulated. */
  minutes: number | null;
}

/** All goals' parts for today added up: a deck that several goals cover counts once. */
export function goalsToday(entries: readonly GoalEntry[]): GoalsToday {
  const counted = new Set<string>();
  const added: { deckIds: readonly string[]; newCards: number }[] = [];
  const out: GoalsToday = { done: 0, today: 0, minutes: 0 };
  const open = entries.filter((entry) => entry.day === "open" || entry.day === "done");
  for (const entry of open.sort((a, b) => a.deckIds.length - b.deckIds.length)) {
    const own = new Set(entry.deckIds);
    // New cards learned for a goal on fewer decks are also learned for the goal around it.
    const inside = added.filter((other) => other.deckIds.every((id) => own.has(id))).reduce((sum, other) => sum + other.newCards, 0);
    const newCards = Math.max(0, entry.newLeft - inside);
    added.push({ deckIds: entry.deckIds, newCards });
    let left = newCards;
    for (const deck of entry.decksToday) {
      if (counted.has(deck.id)) continue;
      counted.add(deck.id);
      out.done += deck.done;
      left += deck.due;
    }
    out.today += left;
    const all = entry.newLeft + entry.due + entry.late;
    if (left > 0) out.minutes = out.minutes === null || entry.minutes === null ? null : out.minutes + (entry.minutes * left) / all;
  }
  out.today += out.done;
  return out;
}

/** The decks a goal can plan: exam decks are tested, not reviewed, and archived or untagged ones rest. */
export function goalDeckIds(deckIds: readonly string[], decks: readonly DeckWithProfile[]): string[] {
  const wanted = new Set(deckIds);
  return decks
    .filter((deck) => wanted.has(deck.id) && !deck.archivedAt && !isUntagged(deck) && deck.profile.examEnabled !== true)
    .map((deck) => deck.id);
}

const NEXT_DAYS = 8;

/** The last study day before today with a review of these decks, looking back to `from`. */
export async function lastStudyDay(
  db: Pick<IDatabaseService, "querySql">,
  deckIds: readonly string[],
  from: Date,
  before: Date,
  rollover: number
): Promise<string | null> {
  if (from >= before) return null;
  const rows = await db.querySql<{ at: string }>(
    `SELECT rl.reviewed_at AS at FROM review_logs rl JOIN flashcards f ON f.id = +rl.flashcard_id
     WHERE f.deck_id IN (${deckIds.map(() => "?").join(", ")}) AND rl.reviewed_at >= ? AND rl.reviewed_at < ?
     ORDER BY rl.reviewed_at DESC LIMIT 1`,
    [...deckIds, from.toISOString(), before.toISOString()],
    { asObject: true }
  );
  return rows[0] ? studyDayKey(new Date(rows[0].at), rollover) : null;
}

/** Every set goal whose decks still exist, the nearest date first. `plans` holds the day's simulations by scope. */
export async function loadGoalEntries(
  db: IDatabaseService,
  settings: DecksSettings,
  plans: ReadonlyMap<string, GoalDayPlan> = new Map(),
  now: Date = new Date()
): Promise<GoalEntry[]> {
  return loadGoalEntriesOf(db, settings, await loadStudyGoals(db), plans, now);
}

/** The same for the given goals, stored or not. */
export async function loadGoalEntriesOf(
  db: IDatabaseService,
  settings: DecksSettings,
  goals: readonly StudyGoal[],
  plans: ReadonlyMap<string, GoalDayPlan>,
  now: Date
): Promise<GoalEntry[]> {
  if (goals.length === 0) return [];
  const rollover = settings.review.nextDayStartsAt;
  const today = studyDayKey(now, rollover);
  const [decks, tree, totals, open, late, studied, finished, forecasts] = await Promise.all([
    db.getAllDecksWithProfiles(),
    new StatisticsService(db, settings).getScopeTree({ counts: false }),
    db.querySql<{ deck_id: string; total: number; seen: number }>(
      `SELECT deck_id, COUNT(*) AS total, SUM(CASE WHEN state <> 'new' THEN 1 ELSE 0 END) AS seen
       FROM flashcards WHERE suspended_at IS NULL AND ${NOT_ARCHIVED} GROUP BY deck_id`,
      [],
      { asObject: true }
    ),
    db.getDeckCardStatsBatch(),
    loadDeckLateCounts(db, now, rollover),
    db.getDailyReviewCountsBatch(rollover),
    db.querySql<{ deck_id: string; n: number }>(
      `SELECT f.deck_id AS deck_id, COUNT(DISTINCT f.id) AS n FROM review_logs rl JOIN flashcards f ON f.id = rl.flashcard_id
       WHERE rl.reviewed_at >= ? AND f.due_date > ? AND f.suspended_at IS NULL GROUP BY f.deck_id`,
      [studyDayStart(now, rollover).toISOString(), now.toISOString()],
      { asObject: true }
    ),
    loadDeckForecasts(db, forecastBounds(now, rollover, NEXT_DAYS)),
  ]);
  const totalOf = new Map(totals.map((row) => [row.deck_id, row]));
  const openOf = new Map(open.map((row) => [row.deckId, row.dueCount]));
  const studiedOf = new Map(studied.map((row) => [row.deckId, row]));
  const finishedOf = new Map(finished.map((row) => [row.deck_id, row.n]));

  const entries: GoalEntry[] = [];
  for (const goal of goals) {
    const trail = scopeTrail(tree, goal.scope);
    const deckIds = trail ? goalDeckIds(trail.node.deckIds, decks) : [];
    if (!trail || deckIds.length === 0) continue;
    const { node, above } = trail;
    const sum = (of: (deckId: string) => number) => deckIds.reduce((n, id) => n + of(id), 0);
    const learnedToday = sum((id) => studiedOf.get(id)?.newCount ?? 0);
    const reviewedToday = sum((id) => studiedOf.get(id)?.reviewCount ?? 0);
    const lateNow = sum((id) => Math.min(late.get(id) ?? 0, openOf.get(id) ?? 0));
    let by = 0;
    const setOn = studyDayStart(new Date(goal.modified), rollover);
    const counts: GoalCounts = {
      total: sum((id) => totalOf.get(id)?.total ?? 0),
      seen: sum((id) => totalOf.get(id)?.seen ?? 0),
      learnedToday,
      studiedToday: learnedToday + reviewedToday > 0,
      done: sum((id) => finishedOf.get(id) ?? 0),
      due: sum((id) => openOf.get(id) ?? 0) - lateNow,
      late: lateNow,
      lastStudied: await lastStudyDay(db, deckIds, setOn, studyDayStart(now, rollover), rollover),
      dueBy: Array.from({ length: NEXT_DAYS }, (_, day) => (by += sum((id) => forecasts.get(id)?.[day] ?? 0))),
    };
    if (counts.total === 0) continue;
    const progress = goalProgress(goal, counts, today, studyDayKey(new Date(goal.modified), rollover), plans.get(goal.scope) ?? null);
    entries.push({
      ...progress,
      goal,
      name: node.name,
      kind: node.kind,
      course: node.kind === "deck" ? (above.find((outer) => outer.kind === "package")?.name ?? null) : null,
      deckIds,
      decksToday: deckIds.map((id) => ({ id, done: finishedOf.get(id) ?? 0, due: openOf.get(id) ?? 0 })),
    });
  }
  // Goals whose date is over come last; the rest keep the nearest date first.
  return entries.sort((a, b) => Number(a.day === "passed") - Number(b.day === "passed"));
}

/** What each goal would keep if nothing more were studied, worked out once for every state of its cards. */
export class GoalRecall {
  private readonly shares = new Map<string, { state: string; share: number }>();

  private stateOf(entry: GoalEntry): string {
    const { goal, daysLeft, total, seen, done, due, late, deckIds } = entry;
    return JSON.stringify([goal.modified, daysLeft, total, seen, done, due, late, deckIds]);
  }

  /** The goals with the share last worked out for each, a changed goal's left out. */
  fill(entries: readonly GoalEntry[]): GoalEntry[] {
    return entries.map((entry) => ({ ...entry, kept: this.shares.get(entry.goal.scope)?.share ?? null }));
  }

  /** Works out the shares that are out of date; true when any was, false once `current` says to stop. */
  async refresh(
    db: IDatabaseService,
    settings: DecksSettings,
    entries: readonly GoalEntry[],
    options: { now?: Date; current?: () => boolean } = {}
  ): Promise<boolean> {
    const { now = new Date(), current = () => true } = options;
    const stats = new StatisticsService(db, settings);
    let changed = false;
    for (const entry of entries) {
      const state = this.stateOf(entry);
      if (entry.day === "passed" || this.shares.get(entry.goal.scope)?.state === state) continue;
      if (!current()) return false;
      const date = studyDayStartAfter(now, settings.review.nextDayStartsAt, entry.daysLeft);
      const { expected } = await stats.getRecallToday(entry.deckIds, date);
      this.shares.set(entry.goal.scope, { state, share: entry.cards > 0 ? Math.min(1, expected / entry.cards) : 0 });
      changed = true;
    }
    return changed && current();
  }
}
