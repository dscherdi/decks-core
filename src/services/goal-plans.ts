import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { DecksSettings } from "../settings";
import { studyDayKey } from "../utils/date-utils";
import { daysBetween, solveGoal } from "./goal-planner";
import { goalDayPlan, loadGoalEntries, type GoalDayPlan, type GoalEntry } from "./goal-progress";
import { StatisticsService } from "./StatisticsService";
import { loadStudyGoals, type StudyGoal } from "./study-goal";

/** The simulated plan of a goal, kept on this device: it is worked out again from the same cards anywhere else. */
interface KeptPlan extends GoalDayPlan {
  /** The goal it was worked out for, by its last change. */
  goal: string;
  /** The study day it was worked out on. */
  day: string;
}

/** A device's own small text store, such as the browser's local storage. */
export interface PlanStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface GoalPlans {
  /** The kept plans of these goals by scope, a changed goal's left out. */
  read(goals: readonly StudyGoal[]): Map<string, GoalDayPlan>;
  /** Whether a goal's plan should be worked out again: daily with a time limit, now and then without one. */
  stale(goal: StudyGoal, today: string): boolean;
  write(goal: Pick<StudyGoal, "scope" | "modified">, today: string, plan: GoalDayPlan): void;
}

const PREFIX = "decks-goal-plans";
/** Without a time limit the plan only gives the pace per card, which changes slowly. */
const KEEP_DAYS = 7;

export function goalPlans(vaultId: string | null, storage: PlanStorage | null): GoalPlans {
  const key = `${PREFIX}:${vaultId ?? ""}`;
  const load = (): Record<string, KeptPlan> => {
    try {
      const parsed: unknown = JSON.parse(storage?.getItem(key) ?? "{}");
      return isPlans(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  return {
    read(goals) {
      const kept = load();
      return new Map(goals.flatMap((goal) => (kept[goal.scope]?.goal === goal.modified ? [[goal.scope, kept[goal.scope]]] : [])));
    },
    stale(goal, today) {
      const kept = load()[goal.scope];
      if (!kept || kept.goal !== goal.modified) return true;
      const age = daysBetween(kept.day, today);
      return goal.minutes !== null ? age !== 0 : !(age >= 0 && age < KEEP_DAYS);
    },
    write(goal, today, plan) {
      try {
        storage?.setItem(key, JSON.stringify({ ...load(), [goal.scope]: { ...plan, goal: goal.modified, day: today } }));
      } catch {
        // A full or missing store only means working the plan out again.
      }
    },
  };
}

/** The goals whose plans need working out again, the nearest date first; passed ones need none. */
export function stalePlans(entries: readonly GoalEntry[], plans: GoalPlans, today: string): GoalEntry[] {
  return entries.filter((entry) => entry.day !== "passed" && plans.stale(entry.goal, today));
}

/** Every set goal as it stands, with the plans this device keeps. */
export async function loadPlannedGoals(db: IDatabaseService, settings: DecksSettings, plans: GoalPlans, now: Date = new Date()): Promise<GoalEntry[]> {
  return loadGoalEntries(db, settings, plans.read(await loadStudyGoals(db)), now);
}

/** Works out the plans that are out of date; true when any was written, false once `current` says to stop. */
export async function refreshGoalPlans(
  db: IDatabaseService,
  settings: DecksSettings,
  entries: readonly GoalEntry[],
  plans: GoalPlans,
  options: { now?: Date; current?: () => boolean } = {}
): Promise<boolean> {
  const { now = new Date(), current = () => true } = options;
  const today = studyDayKey(now, settings.review.nextDayStartsAt);
  const stats = new StatisticsService(db, settings);
  let written = false;
  for (const entry of stalePlans(entries, plans, today)) {
    if (!current()) return false;
    const study = await stats.getGoalStudy(entry.deckIds, now);
    const solved = study && (await solveGoal(study, entry.goal, { current }));
    if (!solved) continue;
    plans.write(entry.goal, today, goalDayPlan(solved));
    written = true;
  }
  return written && current();
}

function isPlans(value: unknown): value is Record<string, KeptPlan> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(isPlan);
}

const NUMBERS = ["pace", "unseen", "minutesForAll", "secondsPerCard", "remembered"] as const;

function isPlan(value: unknown): value is KeptPlan {
  if (typeof value !== "object" || value === null) return false;
  const fields = new Map<string, unknown>(Object.entries(value));
  return (
    typeof fields.get("goal") === "string" &&
    typeof fields.get("day") === "string" &&
    NUMBERS.every((name) => typeof fields.get(name) === "number")
  );
}
