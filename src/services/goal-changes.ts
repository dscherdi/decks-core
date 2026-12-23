import { daysBetween } from "./goal-planner";
import type { GoalDayPlan, GoalEntry } from "./goal-progress";

/** Why a plan is not what it was. */
export interface ChangeCause {
  /** Study days missed since the last one. */
  missed: number;
  /** Cards that joined the goal's decks. */
  added: number;
  /** Seconds an answer takes now and took before, when that changed noticeably. */
  seconds: { now: number; before: number } | null;
}

/** A change to a goal's plan that the learner would notice. */
export type GoalChange =
  /** Late cards that no longer fit in a day; the plan is over them by `until`, if it says so. */
  | { kind: "piled"; cards: number; minutes: number; until: string | null }
  | { kind: "unfit"; cards: number; cause: ChangeCause }
  | { kind: "date"; now: string; before: string; cause: ChangeCause }
  | { kind: "pace"; now: number; before: number; cause: ChangeCause }
  | { kind: "time"; now: number; before: number; cause: ChangeCause };

/** Differences smaller than these are left unsaid. */
const NOTICEABLE = { pace: 2, minutes: 5, share: 0.15, days: 2, piledDays: 3, piledCards: 20 };

function rose(now: number, before: number, least: number, share: number): boolean {
  return now - before >= Math.max(least, before * share);
}

function causeOf(entry: Pick<GoalEntry, "missed">, told: GoalDayPlan, plan: GoalDayPlan): ChangeCause {
  const now = plan.secondsPerAnswer;
  const before = told.secondsPerAnswer;
  const changed = Math.abs(now - before) >= before * NOTICEABLE.share && Math.round(now) !== Math.round(before);
  return { missed: entry.missed, added: Math.max(0, plan.total - told.total), seconds: changed ? { now, before } : null };
}

/** What to tell about a goal: its plan now beside the one the learner last saw; null when little changed. */
export function goalChange(entry: GoalEntry, told: GoalDayPlan, plan: GoalDayPlan): GoalChange | null {
  if (entry.day === "passed") return null;
  const cause = causeOf(entry, told, plan);

  const waiting = entry.open.late + entry.open.due;
  const minutes = (waiting * plan.secondsPerReviewCard) / 60;
  const { minutes: limit } = entry.goal;
  if (entry.missed >= NOTICEABLE.piledDays && entry.open.late >= NOTICEABLE.piledCards && minutes > (limit ?? 1.5 * Math.max(told.averageMinutes, 10))) {
    return { kind: "piled", cards: entry.open.late, minutes, until: limit === null ? null : plan.caughtUp || null };
  }
  if (plan.unseen > 0 && told.unseen === 0) return { kind: "unfit", cards: plan.unseen, cause };
  if (entry.goal.level !== null) {
    const moved = Math.abs(daysBetween(told.date, plan.date));
    return moved >= Math.max(NOTICEABLE.days, entry.daysLeft * 0.05) ? { kind: "date", now: plan.date, before: told.date, cause } : null;
  }
  if (cause.seconds && rose(plan.averageMinutes, told.averageMinutes, NOTICEABLE.minutes, NOTICEABLE.share)) {
    return { kind: "time", now: plan.averageMinutes, before: told.averageMinutes, cause };
  }
  if ((cause.missed > 0 || cause.added > 0) && rose(entry.newPerDay, told.pace, NOTICEABLE.pace, 0.05)) {
    return { kind: "pace", now: entry.newPerDay, before: told.pace, cause };
  }
  return null;
}
