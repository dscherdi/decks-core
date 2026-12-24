import { goalChange } from "../goal-changes";
import { goalProgress, type GoalCounts, type GoalDayPlan, type GoalEntry } from "../goal-progress";
import { DEFAULT_GOAL_FILL, DEFAULT_LEVEL_SHARE, EVERY_WEEKDAY, type StudyGoal } from "../study-goal";

const TODAY = "2027-01-10";
const goal: StudyGoal = {
  scope: "deck:a",
  targetDate: "2027-02-21",
  studyDays: EVERY_WEEKDAY,
  minutes: 45,
  cards: null,
  level: null,
  levelShare: DEFAULT_LEVEL_SHARE,
  fill: DEFAULT_GOAL_FILL,
  modified: "2026-12-23T09:00:00.000Z",
};

const told: GoalDayPlan = {
  pace: 33,
  unseen: 0,
  secondsPerAnswer: 8,
  secondsPerReviewCard: 9.6,
  secondsPerNewCard: 17,
  remembered: 0.93,
  date: "2027-02-21",
  averageMinutes: 29,
  lastNew: "2027-02-15",
  caughtUp: "",
  total: 2400,
};

/** The goal on TODAY, last studied `missed` study days before yesterday. */
function entry(missed: number, more: Partial<GoalCounts> = {}, over: Partial<StudyGoal> = {}, plan = told): GoalEntry {
  const counts: GoalCounts = {
    total: 2400,
    seen: 1500,
    studied: { due: 0, late: 0, fresh: 0 },
    onLevel: 0,
    done: 0,
    due: 60,
    late: 0,
    lastStudied: `2027-01-0${9 - missed}`,
    dueBy: [60, 120],
    ...more,
  };
  const own = { ...goal, ...over };
  return {
    ...goalProgress(own, counts, TODAY, "2026-12-23", plan),
    goal: own,
    name: "A",
    kind: "deck",
    course: null,
    deckIds: ["a"],
    lateBefore: "",
    change: null,
    decksToday: [],
  };
}

describe("what changed in a goal's plan", () => {
  it("says nothing while the plan holds, or once the goal is over", () => {
    expect(goalChange(entry(0), told, { ...told, averageMinutes: 31 })).toBeNull();
    expect(goalChange({ ...entry(2), day: "passed" }, told, { ...told, unseen: 400 })).toBeNull();
  });

  it("tells a higher pace after missed days, but not one that rose on its own", () => {
    const plan = { ...told, pace: 36 };
    expect(goalChange(entry(2, {}, {}, plan), told, plan)).toEqual({ kind: "pace", now: 36, before: 33, cause: { missed: 2, added: 0, seconds: null } });
    expect(goalChange(entry(0, {}, {}, plan), told, plan)).toBeNull();
    expect(goalChange(entry(0, {}, {}, plan), told, { ...plan, total: 2520 })).toMatchObject({ kind: "pace", cause: { added: 120 } });
  });

  it("tells more time a day when the cards take longer", () => {
    const slow = { ...told, secondsPerAnswer: 11, averageMinutes: 38 };
    expect(goalChange(entry(0), told, slow)).toEqual({
      kind: "time",
      now: 38,
      before: 29,
      cause: { missed: 0, added: 0, seconds: { now: 11, before: 8 } },
    });
    expect(goalChange(entry(0), told, { ...slow, secondsPerAnswer: 8.4 })).toBeNull();
  });

  it("tells when cards no longer fit, once", () => {
    const short = { ...told, unseen: 443, secondsPerAnswer: 11 };
    expect(goalChange(entry(0), told, short)).toMatchObject({ kind: "unfit", cards: 443 });
    expect(goalChange(entry(0), short, { ...short, unseen: 460 })).toBeNull();
  });

  it("tells a level's new date only when it moved by days", () => {
    const level = { level: "mature" as const, targetDate: "2027-02-23" };
    const before = { ...told, date: "2027-02-23" };
    const later = { ...told, date: "2027-02-27" };
    expect(goalChange(entry(2, {}, level, later), before, later)).toMatchObject({ kind: "date", now: "2027-02-27", before: "2027-02-23", cause: { missed: 2 } });
    const near = { ...told, date: "2027-02-24" };
    expect(goalChange(entry(2, {}, level, near), before, near)).toBeNull();
  });

  it("tells about the pile after a week off before anything else", () => {
    const back = { ...told, unseen: 20, caughtUp: "2027-01-12" };
    const away = entry(7, { late: 448, due: 60, lastStudied: "2027-01-02" }, {}, back);
    const change = goalChange(away, told, back);
    expect(change).toMatchObject({ kind: "piled", cards: 448, until: "2027-01-12" });
    expect(change?.kind === "piled" && Math.round(change.minutes)).toBe(81);
    // A few late cards are no pile.
    expect(goalChange(entry(7, { late: 12, lastStudied: "2027-01-02" }), told, told)).toBeNull();
  });
});
