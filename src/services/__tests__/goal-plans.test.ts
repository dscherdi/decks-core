import type { GoalDayPlan, GoalEntry } from "../goal-progress";
import { goalPlans as goalPlansIn, stalePlans, type GoalPlans, type PlanStorage } from "../goal-plans";
import { DEFAULT_GOAL_FILL, DEFAULT_LEVEL_SHARE, type StudyGoal } from "../study-goal";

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
  level: null,
  levelShare: DEFAULT_LEVEL_SHARE,
  fill: DEFAULT_GOAL_FILL,
  modified: "2026-12-22T10:00:00.000Z",
};
const plan: GoalDayPlan = {
  pace: 10,
  unseen: 0,
  secondsPerAnswer: 8,
  secondsPerReviewCard: 9,
  secondsPerNewCard: 17,
  remembered: 0.94,
  date: "2027-02-12",
  averageMinutes: 7,
  lastNew: "2027-02-05",
  caughtUp: "",
  total: 480,
};

const entry = (over: Partial<GoalEntry> = {}): GoalEntry => ({
  goal,
  name: "Analysis I",
  kind: "deck",
  course: null,
  deckIds: ["a"],
  decksToday: [{ id: "a", done: 0, due: 7 }],
  lateBefore: "2026-12-22T03:00:00.000Z",
  change: null,
  date: "2027-02-12",
  daysLeft: 52,
  onLevel: 0,
  open: { due: 7, late: 0, fresh: 310 },
  studied: { due: 0, late: 0, fresh: 0 },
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
  unseen: 0,
  seenBy: "2027-02-05",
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

  it("works a plan out again each day, also when the clock went back", () => {
    const plans = goalPlans("v");
    expect(plans.stale(goal, "2026-12-22")).toBe(true);
    plans.write(goal, "2026-12-22", plan);
    expect(plans.stale(goal, "2026-12-22")).toBe(false);
    expect(plans.stale(goal, "2026-12-23")).toBe(true);
    expect(plans.stale(goal, "2026-12-20")).toBe(true);
  });

  it("remembers the plan the learner last saw until they have seen the new one", () => {
    const plans = goalPlans("v");
    const told = () => plans.told([goal]).get("deck:a")?.pace;
    plans.write(goal, "2026-12-22", plan);
    plans.write(goal, "2026-12-25", { ...plan, pace: 14 });
    expect([plans.read([goal]).get("deck:a")?.pace, told()]).toEqual([14, 10]);
    plans.accept(goal);
    expect(told()).toBe(14);
    // Setting the goal again shows its new plan, so nothing is left to tell.
    const again = { ...goal, modified: "2026-12-26T10:00:00.000Z" };
    plans.write(again, "2026-12-26", { ...plan, pace: 20 });
    expect(plans.told([again]).get("deck:a")?.pace).toBe(20);
  });

  it("works a plan of an earlier version out again", () => {
    kept.set("decks-goal-plans:v", JSON.stringify({ "deck:a": { pace: 10, unseen: 0, minutesForAll: 7, secondsPerCard: 11, remembered: 0.94, goal: goal.modified, day: "2026-12-22" } }));
    expect(goalPlans("v").stale(goal, "2026-12-22")).toBe(true);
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
