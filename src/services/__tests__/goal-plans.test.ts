import type { GoalDayPlan, GoalEntry } from "../goal-progress";
import { goalPlans as goalPlansIn, stalePlans, type GoalPlans, type PlanStorage } from "../goal-plans";
import type { StudyGoal } from "../study-goal";

const kept = new Map<string, string>();
const storage: PlanStorage = {
  getItem: (key) => kept.get(key) ?? null,
  setItem: (key, value) => void kept.set(key, value),
};
const goalPlans = (vaultId: string): GoalPlans => goalPlansIn(vaultId, storage);

const goal: StudyGoal = {
  scope: "deck:a",
  targetDate: "2027-02-12",
  studyDays: [1, 2, 3, 4, 5],
  minutes: 10,
  cards: null,
  modified: "2026-12-22T10:00:00.000Z",
};
const plan: GoalDayPlan = { pace: 10, unseen: 0, minutesForAll: 7, secondsPerCard: 11, remembered: 0.94 };

const entry = (over: Partial<GoalEntry> = {}): GoalEntry => ({
  goal,
  name: "Analysis I",
  kind: "deck",
  course: null,
  deckIds: ["a"],
  decksToday: [{ id: "a", done: 0, due: 7 }],
  daysLeft: 52,
  total: 480,
  cards: 480,
  seen: 170,
  newPerDay: 10,
  newLeft: 10,
  due: 7,
  late: 0,
  studiedToday: false,
  done: 0,
  today: 17,
  day: "open",
  status: "onTrack",
  missed: 0,
  paceBefore: 10,
  unseen: 0,
  minutesForAll: 7,
  minutes: 3,
  remembered: 0.94,
  kept: null,
  next: null,
  ...over,
});

describe("goal plans kept on the device", () => {
  beforeEach(() => kept.clear());

  it("returns a kept plan until the goal changes", () => {
    goalPlans("v").write(goal, "2026-12-22", plan);
    expect(goalPlans("v").read([goal]).get("deck:a")).toMatchObject(plan);
    expect(goalPlans("v").read([{ ...goal, modified: "2026-12-23T10:00:00.000Z" }]).size).toBe(0);
  });

  it("keeps each vault's plans apart", () => {
    goalPlans("v").write(goal, "2026-12-22", plan);
    expect(goalPlans("w").read([goal]).size).toBe(0);
  });

  it("works a plan with a time limit out again each day, and one without after a week", () => {
    const plans = goalPlans("v");
    expect(plans.stale(goal, "2026-12-22")).toBe(true);
    plans.write(goal, "2026-12-22", plan);
    expect(plans.stale(goal, "2026-12-22")).toBe(false);
    expect(plans.stale(goal, "2026-12-23")).toBe(true);
    const open = { ...goal, minutes: null };
    expect(plans.stale(open, "2026-12-28")).toBe(false);
    expect(plans.stale(open, "2026-12-29")).toBe(true);
  });

  it("works a plan out again when the clock went back", () => {
    const plans = goalPlans("v");
    plans.write(goal, "2026-12-22", plan);
    expect(plans.stale({ ...goal, minutes: null }, "2026-12-20")).toBe(true);
  });

  it("ignores what it cannot read", () => {
    kept.set("decks-goal-plans:v", '{"deck:a":{"goal":1}}');
    expect(goalPlans("v").read([goal]).size).toBe(0);
    kept.set("decks-goal-plans:v", "no json");
    expect(goalPlans("v").read([goal]).size).toBe(0);
    expect(goalPlansIn("v", null).read([goal]).size).toBe(0);
  });

  it("leaves passed goals alone", () => {
    expect(stalePlans([entry(), entry({ day: "passed" })], goalPlans("v"), "2026-12-22")).toHaveLength(1);
  });
});
