import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { DecksSettings } from "../settings";
import { studyDayKey } from "../utils/date-utils";
import { goalChange } from "./goal-changes";
import { solveGoal } from "./goal-planner";
import { goalDayPlan, loadGoalEntries, type GoalDayPlan, type GoalEntry } from "./goal-progress";
import { StatisticsService } from "./StatisticsService";
import { loadStudyGoals, type StudyGoal } from "./study-goal";

/** The simulated plan of a goal, kept on this device: it is worked out again from the same cards anywhere else. */
interface KeptPlan extends GoalDayPlan {
  /** The goal it was worked out for, by its last change. */
  goal: string;
  /** The study day it was worked out on. */
  day: string;
  /** The plan the learner last saw. */
  told: GoalDayPlan;
}

/** A device's own small text store, such as the browser's local storage. */
export interface PlanStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface GoalPlans {
  /** The kept plans of these goals by scope, a changed goal's left out. */
  read(goals: readonly StudyGoal[]): Map<string, GoalDayPlan>;
  /** The plans of these goals that the learner last saw, by scope. */
  told(goals: readonly StudyGoal[]): Map<string, GoalDayPlan>;
  /** Whether a goal's plan should be worked out again, which is once a day. */
  stale(goal: StudyGoal, today: string): boolean;
  /** Keeps a plan; one worked out for a goal the learner has just set counts as seen. */
  write(goal: Pick<StudyGoal, "scope" | "modified">, today: string, plan: GoalDayPlan): void;
  /** The learner has seen the plan as it is now. */
  accept(goal: Pick<StudyGoal, "scope" | "modified">): void;
}

const PREFIX = "decks-goal-plans";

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
  const save = (scope: string, kept: KeptPlan): void => {
    try {
      storage?.setItem(key, JSON.stringify({ ...load(), [scope]: kept }));
    } catch {
      // A full or missing store only means working the plan out again.
    }
  };
  const keptOf = (goals: readonly StudyGoal[]): [string, KeptPlan][] => {
    const kept = load();
    return goals.flatMap(({ scope, modified }): [string, KeptPlan][] => (kept[scope]?.goal === modified ? [[scope, kept[scope]]] : []));
  };
  return {
    read: (goals) => new Map(keptOf(goals)),
    told: (goals) => new Map(keptOf(goals).map(([scope, kept]) => [scope, kept.told])),
    stale(goal, today) {
      const kept = load()[goal.scope];
      return !kept || kept.goal !== goal.modified || kept.day !== today;
    },
    write(goal, today, plan) {
      const kept = load()[goal.scope];
      save(goal.scope, { ...plan, goal: goal.modified, day: today, told: kept?.goal === goal.modified ? kept.told : plan });
    },
    accept(goal) {
      const kept = load()[goal.scope];
      if (kept?.goal === goal.modified) save(goal.scope, { ...kept, told: planOf(kept) });
    },
  };
}

function planOf(kept: KeptPlan): GoalDayPlan {
  const plan: GoalDayPlan & Partial<Pick<KeptPlan, "goal" | "day" | "told">> = { ...kept };
  delete plan.goal;
  delete plan.day;
  delete plan.told;
  return plan;
}

/** The goals whose plans need working out again, the nearest date first; passed ones need none. */
export function stalePlans(entries: readonly GoalEntry[], plans: GoalPlans, today: string): GoalEntry[] {
  return entries.filter((entry) => entry.day !== "passed" && plans.stale(entry.goal, today));
}

/** Every set goal as it stands, with the plans this device keeps and what changed in them. */
export async function loadPlannedGoals(db: IDatabaseService, settings: DecksSettings, plans: GoalPlans, now: Date = new Date()): Promise<GoalEntry[]> {
  const goals = await loadStudyGoals(db);
  const known = plans.read(goals);
  const told = plans.told(goals);
  const entries = await loadGoalEntries(db, settings, known, now);
  return entries.map((entry) => {
    const plan = known.get(entry.goal.scope);
    const before = told.get(entry.goal.scope);
    return plan && before ? { ...entry, change: goalChange(entry, before, plan) } : entry;
  });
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
    if (!study) continue;
    const setOn = studyDayKey(new Date(entry.goal.modified), settings.review.nextDayStartsAt);
    const solved = await solveGoal({ ...study, setOn }, entry.goal, { current });
    if (!solved) continue;
    plans.write(entry.goal, today, goalDayPlan(solved, study.total));
    written = true;
  }
  return written && current();
}

function isPlans(value: unknown): value is Record<string, KeptPlan> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(isKept);
}

const NUMBERS = ["pace", "unseen", "secondsPerAnswer", "secondsPerCard", "secondsPerReviewCard", "secondsPerNewCard", "remembered", "averageMinutes", "total"] as const;
const TEXTS = ["date", "lastNew", "caughtUp"] as const;

function fieldsOf(value: unknown): Map<string, unknown> {
  return new Map<string, unknown>(typeof value === "object" && value !== null ? Object.entries(value) : []);
}

function isPlan(value: unknown): value is GoalDayPlan {
  const fields = fieldsOf(value);
  return NUMBERS.every((name) => typeof fields.get(name) === "number") && TEXTS.every((name) => typeof fields.get(name) === "string");
}

function isKept(value: unknown): value is KeptPlan {
  const fields = fieldsOf(value);
  return isPlan(value) && typeof fields.get("goal") === "string" && typeof fields.get("day") === "string" && isPlan(fields.get("told"));
}
