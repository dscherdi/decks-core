import type { IDatabaseService } from "../database/DatabaseService.interface";
import { NOT_ARCHIVED } from "../database/schemas";
import type { DeckWithProfile } from "../database/types";
import type { DecksSettings } from "../settings";
import { studyDayKey, studyDayStart, studyDayStartAfter } from "../utils/date-utils";
import { scopeTrail, type ScopeKind } from "../utils/stats-scope";
import { forecastBounds, loadDeckForecasts, loadDeckLateCounts } from "./DeckNumbers";
import { NO_CARDS, wantedToday, withinSeconds, levelDays, type DayCards } from "./goal-days";
import {
  ASSUMED_SECONDS,
  cardsForLevel,
  dateAfter,
  daysBetween,
  goalNeed,
  goalPace,
  lateBefore,
  lateDaysLeft,
  levelShareOf,
  secondsLeft,
  weekdayOf,
  type SolvedGoal,
} from "./goal-planner";
import type { GoalChange } from "./goal-changes";
import type { SessionOptions } from "./Scheduler";
import { StatisticsService } from "./StatisticsService";
import { GOAL_LEVELS, loadStudyGoals, type GoalLevel, type GoalTerms, type StudyGoal } from "./study-goal";
import { isUntagged } from "./untagged-decks";

/** What the day's simulation of a goal found, kept so the deck list need not simulate again. */
export interface GoalDayPlan {
  /** New cards a study day. */
  pace: number;
  /** Cards still unseen on the date. */
  unseen: number;
  /** Seconds an answer takes, and a card on a day, apart for a reviewed one and a new one. */
  secondsPerAnswer: number;
  secondsPerReviewCard: number;
  secondsPerNewCard: number;
  /** Share of the goal's cards expected to be remembered on the date, from 0 to 1. */
  remembered: number;
  /** The goal's date; for a level, the day it is expected on. */
  date: string;
  averageMinutes: number;
  /** The day the last new card comes; empty when none is left. */
  lastNew: string;
  /** The day the late cards are caught up; empty without any. */
  caughtUp: string;
  /** Cards the goal covered. */
  total: number;
}

export function goalDayPlan({ plan }: Pick<SolvedGoal, "plan">, total: number = plan.cards): GoalDayPlan {
  return {
    pace: plan.newPerDay,
    unseen: plan.cards - plan.seen,
    secondsPerAnswer: plan.secondsPerAnswer,
    secondsPerReviewCard: plan.secondsPerReviewCard,
    secondsPerNewCard: plan.secondsPerNewCard,
    remembered: plan.cards > 0 ? plan.remembered / plan.cards : 0,
    date: plan.terms.targetDate,
    averageMinutes: plan.averageMinutes,
    lastNew: plan.lastNewDate ?? "",
    caughtUp: plan.caughtUpDate ?? "",
    total,
  };
}

/** A goal's cards as they stand now. */
export interface GoalCounts {
  total: number;
  /** Reviewed at least once, today's included. */
  seen: number;
  /** Different cards studied today, by kind. */
  studied: DayCards;
  /** Different cards answered today that are not due again yet. */
  done: number;
  /** Cards due now; late are those a planned study day has passed over. */
  due: number;
  late: number;
  /** Cards on the goal's level or above it, and the share of them that has to be. */
  onLevel: number;
  levelShare: number;
  /** The last day before today with a review, as `YYYY-MM-DD`; null when none since the goal was set. */
  lastStudied: string | null;
  /** Cards due by the end of each day from today, those before it included. */
  dueBy: readonly number[];
}

export interface GoalProgress {
  /** The goal's date; for a level, the day it is expected on now. */
  date: string;
  /** Days until the date; negative once it has passed. */
  daysLeft: number;
  total: number;
  /** Cards the goal is about, and how many of them are seen. */
  cards: number;
  seen: number;
  /** How many of them are on the goal's level, 0 for a goal by a date; and the share that has to be. */
  onLevel: number;
  levelShare: number;
  /** New cards on a study day now, and what is left of them today. */
  newPerDay: number;
  newLeft: number;
  /** What is left today of the due cards and of the late ones. */
  due: number;
  late: number;
  /** All that is open now, today's part or not. */
  open: DayCards;
  studied: DayCards;
  studiedToday: boolean;
  /** Cards done today, out of these and what is left of today's part. */
  done: number;
  today: number;
  /** Today's part still open, done, not due today, or the goal is over. */
  day: "open" | "done" | "off" | "passed";
  status: "onTrack" | "tooLittleTime";
  /** Study days without a review since the last one. */
  missed: number;
  /** Cards left unseen on the date when time is too little. */
  unseen: number;
  /** The day every card is seen; null when some stay unseen, or all are seen already. */
  seenBy: string | null;
  /** Minutes today's part still takes; null before the goal was simulated. */
  minutes: number | null;
  /** Share of the cards expected to be remembered on the date; null before the goal was simulated. */
  remembered: number | null;
  /** The same if nothing more were studied; null until it was worked out. */
  kept: number | null;
  /** The next study day's part. */
  next: (DayCards & { days: number }) | null;
}

/** Study days after `from` and before `to`. */
function studyDaysInside(goal: GoalTerms, from: string, to: string): number {
  let count = 0;
  for (let day = 1; day < daysBetween(from, to); day++) {
    if (goal.studyDays.includes(weekdayOf(dateAfter(from, day)))) count++;
  }
  return count;
}

/** What a goal asks for on a study day, from the cards open then and those done on it. */
export function goalPart(
  goal: GoalTerms,
  at: { day: string; setOn: string; total: number; seen: number },
  open: DayCards,
  done: DayCards,
  plan: GoalDayPlan | null
): { pace: number; part: DayCards } {
  const study = { today: at.day, total: at.total, seen: at.seen, learnedToday: done.fresh };
  const { need } = goalNeed(goal, study);
  const even = goalPace(goal, study);
  // Within a limit the plan may ask for more a day than evenly, to use the time that reviews take later.
  const pace = goal.fill.newCards ?? (goal.level !== null ? (plan?.pace ?? even) : goal.minutes !== null ? Math.max(even, plan?.pace ?? 0) : even);
  const wanted = wantedToday({ ...open, fresh: Math.max(0, need - done.fresh) }, done, {
    fill: goal.fill,
    lateDays: lateDaysLeft(goal, at.setOn, at.day),
    pace,
  });
  const seconds = {
    review: plan?.secondsPerReviewCard ?? ASSUMED_SECONDS,
    fresh: plan?.secondsPerNewCard ?? 2 * ASSUMED_SECONDS,
  };
  return { pace, part: withinSeconds(wanted, goal.fill.order, seconds, secondsLeft(goal.minutes, done, seconds)) };
}

export function dayCards(part: DayCards): number {
  return part.due + part.late + part.fresh;
}

/** Where a goal stands today; `setOn` is the study day it was last set or changed on. */
export function goalProgress(
  goal: StudyGoal,
  counts: GoalCounts,
  today: string,
  setOn: string,
  plan: GoalDayPlan | null = null
): GoalProgress {
  const { cards, need } = goalNeed(goal, { ...counts, learnedToday: counts.studied.fresh });
  const reached = goal.level !== null && counts.onLevel >= cardsForLevel(cards, counts.levelShare);
  // A level has no date of its own, so one that went by only waits to be worked out again.
  const expected = goal.level === null ? goal.targetDate : (plan?.date ?? goal.targetDate);
  const date = goal.level !== null && !reached && expected <= today ? dateAfter(today, 1) : expected;
  const terms = { ...goal, targetDate: date };
  const daysLeft = daysBetween(today, date);
  const passed = reached || daysLeft < 0;
  const studyDay = !passed && (daysLeft === 0 || goal.studyDays.includes(weekdayOf(today)));
  const open: DayCards = { due: counts.due, late: counts.late, fresh: Math.max(0, need - counts.studied.fresh) };
  const at = { setOn, total: counts.total, seen: counts.seen };
  const { pace, part } = goalPart(terms, { ...at, day: today }, open, counts.studied, plan);
  const left = studyDay ? part : NO_CARDS;
  const studiedToday = dayCards(counts.studied) > 0;
  const day = passed ? "passed" : !studyDay ? "off" : dayCards(left) > 0 ? "open" : "done";
  const since = counts.lastStudied !== null && counts.lastStudied > setOn ? counts.lastStudied : setOn;
  const missed = day === "passed" || (day === "done" && studiedToday) ? 0 : studyDaysInside(goal, since, today);

  let next: GoalProgress["next"] = null;
  for (let ahead = 1; ahead < Math.min(daysLeft, counts.dueBy.length); ahead++) {
    const then = dateAfter(today, ahead);
    if (!goal.studyDays.includes(weekdayOf(then))) continue;
    const arriving = counts.dueBy[ahead] - counts.dueBy[0];
    // Due cards that today's part leaves over are late by then; on a day off they simply wait.
    const waiting = studyDay ? { due: arriving, late: open.late - left.late + open.due - left.due } : { due: arriving + open.due, late: open.late };
    next = { days: ahead, ...goalPart(terms, { ...at, day: then }, { ...waiting, fresh: 0 }, NO_CARDS, plan).part };
    break;
  }
  const seconds = plan && { review: plan.secondsPerReviewCard, fresh: plan.secondsPerNewCard };
  return {
    date,
    daysLeft,
    total: counts.total,
    cards,
    seen: Math.min(cards, counts.seen),
    onLevel: goal.level === null ? 0 : Math.min(cards, counts.onLevel),
    levelShare: counts.levelShare,
    newPerDay: pace,
    newLeft: left.fresh,
    due: left.due,
    late: left.late,
    open,
    studied: counts.studied,
    studiedToday,
    done: counts.done,
    today: counts.done + dayCards(left),
    day,
    status: goal.level === null && plan !== null && plan.unseen > 0 && !passed ? "tooLittleTime" : "onTrack",
    missed,
    unseen: plan?.unseen ?? 0,
    seenBy: plan && plan.unseen === 0 && plan.lastNew !== "" ? plan.lastNew : null,
    minutes: seconds ? ((left.due + left.late) * seconds.review + left.fresh * seconds.fresh) / 60 : null,
    remembered: plan?.remembered ?? null,
    kept: null,
    next,
  };
}

/** What a goal's button starts: today's part, or the next study day's once it is done; null with nothing to start. */
export function goalSession(entry: GoalProgress & Pick<GoalEntry, "goal" | "lateBefore">): SessionOptions | null {
  if (entry.day === "passed") return null;
  const { fill } = entry.goal;
  // Studying ahead takes the next day's part, as far as its cards are due by now.
  const next = entry.next ?? NO_CARDS;
  const late = Math.min(entry.open.late, next.late);
  const ahead = { due: Math.min(entry.open.due, next.due + next.late - late), late, fresh: next.fresh };
  const part = entry.day === "open" ? { due: entry.due, late: entry.late, fresh: entry.newLeft } : ahead;
  if (dayCards(part) === 0) return null;
  return {
    newCards: part.fresh,
    dueCards: part.due,
    lateCards: part.late,
    lateBefore: entry.lateBefore,
    order: fill.order,
    decks: fill.together ? "together" : "apart",
    since: entry.goal.modified,
    ...(fill.newOrder ? { newOrder: fill.newOrder } : {}),
  };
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
  /** Cards due before this instant are the goal's late ones. */
  lateBefore: string;
  /** What to tell the learner about the plan since they last saw it; null when nothing they would notice changed. */
  change: GoalChange | null;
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
    const due = entry.decksToday.reduce((sum, deck) => sum + deck.due, 0);
    let uncounted = 0;
    for (const deck of entry.decksToday) {
      if (counted.has(deck.id)) continue;
      counted.add(deck.id);
      out.done += deck.done;
      uncounted += deck.due;
    }
    // A goal that leaves some cards for later days takes its part of each deck.
    const left = newCards + (due > 0 ? Math.round(((entry.due + entry.late) * uncounted) / due) : 0);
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

interface TotalsRow extends Record<GoalLevel, number> {
  deck_id: string;
  total: number;
  seen: number;
}

/** Late cards per deck: those open now, and those reviewed today. */
interface LateNumbers {
  open: Map<string, number>;
  done: Map<string, number>;
}

async function loadLateNumbers(db: IDatabaseService, now: Date, rollover: number, before: string): Promise<LateNumbers> {
  const [open, done] = await Promise.all([
    loadDeckLateCounts(db, now, rollover, before),
    db.querySql<{ deck_id: string; n: number }>(
      `SELECT f.deck_id AS deck_id, COUNT(DISTINCT rl.flashcard_id) AS n FROM review_logs rl JOIN flashcards f ON f.id = rl.flashcard_id
       WHERE rl.reviewed_at >= ? AND rl.old_state = 'review' AND rl.old_due_at < ? GROUP BY f.deck_id`,
      [studyDayStart(now, rollover).toISOString(), before],
      { asObject: true }
    ),
  ]);
  return { open, done: new Map(done.map((row) => [row.deck_id, row.n])) };
}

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
  const [decks, tree, totals, open, studied, finished, forecasts] = await Promise.all([
    db.getAllDecksWithProfiles(),
    new StatisticsService(db, settings).getScopeTree({ counts: false }),
    db.querySql<TotalsRow>(
      `SELECT deck_id, COUNT(*) AS total, SUM(CASE WHEN state <> 'new' THEN 1 ELSE 0 END) AS seen,
         ${GOAL_LEVELS.map((level) => `SUM(CASE WHEN state = 'review' AND stability >= ? THEN 1 ELSE 0 END) AS ${level}`).join(", ")}
       FROM flashcards WHERE suspended_at IS NULL AND ${NOT_ARCHIVED} GROUP BY deck_id`,
      GOAL_LEVELS.map(levelDays),
      { asObject: true }
    ),
    db.getDeckCardStatsBatch(),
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
  const retentionOf = new Map(decks.map((deck) => [deck.id, deck.profile.fsrs.requestRetention]));
  const openOf = new Map(open.map((row) => [row.deckId, row.dueCount]));
  const studiedOf = new Map(studied.map((row) => [row.deckId, row]));
  const finishedOf = new Map(finished.map((row) => [row.deck_id, row.n]));
  // Goals on the same weekdays call the same cards late, so each cutoff is read once.
  const cutoffs = new Map<string, Promise<LateNumbers>>();
  const lateNumbers = (before: string): Promise<LateNumbers> => {
    const known = cutoffs.get(before);
    if (known) return known;
    const read = loadLateNumbers(db, now, rollover, before);
    cutoffs.set(before, read);
    return read;
  };

  const entries: GoalEntry[] = [];
  for (const goal of goals) {
    const trail = scopeTrail(tree, goal.scope);
    const deckIds = trail ? goalDeckIds(trail.node.deckIds, decks) : [];
    if (!trail || deckIds.length === 0) continue;
    const { node, above } = trail;
    const sum = (of: (deckId: string) => number) => deckIds.reduce((n, id) => n + of(id), 0);
    const cutoff = studyDayStartAfter(now, rollover, lateBefore(goal.studyDays, today)).toISOString();
    const late = await lateNumbers(cutoff);
    const lateNow = sum((id) => Math.min(late.open.get(id) ?? 0, openOf.get(id) ?? 0));
    const lateDone = sum((id) => late.done.get(id) ?? 0);
    const reviewed = sum((id) => studiedOf.get(id)?.reviewCount ?? 0);
    const { level } = goal;
    let by = 0;
    const setOn = studyDayStart(new Date(goal.modified), rollover);
    const counts: GoalCounts = {
      total: sum((id) => totalOf.get(id)?.total ?? 0),
      seen: sum((id) => totalOf.get(id)?.seen ?? 0),
      studied: { due: Math.max(0, reviewed - lateDone), late: lateDone, fresh: sum((id) => studiedOf.get(id)?.newCount ?? 0) },
      onLevel: level === null ? 0 : sum((id) => totalOf.get(id)?.[level] ?? 0),
      levelShare: levelShareOf(
        deckIds.map((id) => ({ cards: totalOf.get(id)?.total ?? 0, retention: retentionOf.get(id) ?? 0 }))
      ),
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
      lateBefore: cutoff,
      change: null,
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
