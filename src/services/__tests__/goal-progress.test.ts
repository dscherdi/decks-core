import { goalProgress, goalSession, goalShare, goalsToday, type GoalCounts, type GoalDayPlan, type GoalEntry, type GoalProgress } from "../goal-progress";
import { DEFAULT_GOAL_FILL, DEFAULT_LEVEL_SHARE, EVERY_WEEKDAY, type StudyGoal } from "../study-goal";

const goal: StudyGoal = {
  scope: "deck:a",
  targetDate: "2027-02-12",
  studyDays: [1, 2, 3, 4, 5],
  minutes: null,
  cards: null,
  level: null,
  levelShare: DEFAULT_LEVEL_SHARE,
  fill: DEFAULT_GOAL_FILL,
  modified: "2026-12-22T09:00:00.000Z",
};
/** Cards studied today, by kind. */
const studied = (fresh: number, due = 0, late = 0) => ({ due, late, fresh });
const LATE_BEFORE = "2026-12-22T03:00:00.000Z";
const sessionOf = (progress: GoalProgress, own: StudyGoal = goal) => goalSession({ ...progress, goal: own, lateBefore: LATE_BEFORE });

const counts = (more: Partial<GoalCounts> = {}): GoalCounts => ({
  total: 480,
  seen: 170,
  studied: studied(0),
  onLevel: 0,
  done: 0,
  due: 22,
  late: 0,
  lastStudied: null,
  dueBy: [22, 45, 53, 68, 77, 91, 122, 142],
  ...more,
});

const TUESDAY = "2026-12-22";

describe("goalProgress", () => {
  it("gives today's part on the day the goal is set", () => {
    expect(goalProgress(goal, counts(), TUESDAY, TUESDAY)).toMatchObject({
      daysLeft: 52,
      newPerDay: 10,
      newLeft: 10,
      due: 22,
      day: "open",
      status: "onTrack",
      missed: 0,
      minutes: null,
      next: { days: 1, fresh: 10, due: 23, late: 0 },
    });
  });

  it("counts down as cards are learned and is done at the end", () => {
    const part = goalProgress(goal, counts({ seen: 174, studied: studied(4), due: 6 }), TUESDAY, TUESDAY);
    expect(part).toMatchObject({ newPerDay: 10, newLeft: 6, day: "open", seen: 174 });
    const done = goalProgress(goal, counts({ seen: 180, studied: studied(10), due: 0 }), TUESDAY, TUESDAY);
    expect(done).toMatchObject({ newLeft: 0, day: "done", status: "onTrack", next: { days: 1 } });
  });

  it("asks for nothing on a day off, and names the next study day", () => {
    const saturday = goalProgress(goal, counts(), "2026-12-26", TUESDAY);
    expect(saturday).toMatchObject({ day: "off", newLeft: 0, next: { days: 2 } });
  });

  it("says how many study days were missed and asks for a little more", () => {
    // Studied on Thursday 14 January, then nothing on Friday or Monday.
    const late = goalProgress(goal, counts({ seen: 350, lastStudied: "2027-01-14", late: 73, due: 24 }), "2027-01-19", TUESDAY);
    expect(late).toMatchObject({ missed: 2, status: "onTrack", newPerDay: 9 });
  });

  it("counts nothing missed since a change to the goal", () => {
    expect(goalProgress(goal, counts({ lastStudied: "2026-12-10" }), "2027-01-19", "2027-01-18").missed).toBe(0);
  });

  const plan: GoalDayPlan = {
    pace: 14,
    unseen: 0,
    secondsPerAnswer: 8,
    secondsPerReviewCard: 10,
    secondsPerNewCard: 20,
    remembered: 0.93,
    date: "2027-02-12",
    averageMinutes: 9,
    lastNew: "2027-02-05",
    caughtUp: "",
    total: 480,
  };

  it("fills the day up to its limit, due cards first", () => {
    const short = goalProgress({ ...goal, minutes: 5 }, counts(), TUESDAY, TUESDAY, { ...plan, unseen: 192, remembered: 0.55 });
    // 22 reviews take 220 of the 300 seconds, which leaves time for 4 new cards.
    expect(short).toMatchObject({ newPerDay: 14, newLeft: 4, due: 22, status: "tooLittleTime", unseen: 192, seenBy: null, minutes: 5 });
    const full = goalProgress({ ...goal, minutes: 2 }, counts(), TUESDAY, TUESDAY, plan);
    expect(full).toMatchObject({ newLeft: 0, due: 12, open: { due: 22 } });
    // Without a limit the same plan only tells the time it takes.
    expect(goalProgress(goal, counts(), TUESDAY, TUESDAY, plan)).toMatchObject({ newPerDay: 10, status: "onTrack", unseen: 0, seenBy: "2027-02-05" });
  });

  it("does not ask for more after what it asked for is done", () => {
    const own = { ...goal, minutes: 5 };
    const done = goalProgress(own, counts({ seen: 174, due: 0, studied: studied(4, 22), done: 26 }), TUESDAY, TUESDAY, plan);
    expect(done).toMatchObject({ day: "done", newLeft: 0, done: 26, today: 26 });
  });

  it("spreads late cards over two weeks of study days", () => {
    const daily = { ...goal, studyDays: EVERY_WEEKDAY };
    expect(goalProgress(daily, counts({ late: 140 }), TUESDAY, TUESDAY)).toMatchObject({ late: 10, due: 22, open: { late: 140 } });
    // Four of the day's ten are done.
    expect(goalProgress(daily, counts({ late: 136, studied: studied(0, 0, 4) }), TUESDAY, TUESDAY).late).toBe(6);
    expect(goalProgress({ ...daily, fill: { ...DEFAULT_GOAL_FILL, lateDays: 0 } }, counts({ late: 140 }), TUESDAY, TUESDAY).late).toBe(140);
  });

  it("keeps to a fixed number of new cards and of due ones", () => {
    const fixed = { ...goal, fill: { ...DEFAULT_GOAL_FILL, newCards: 4, dueCards: 15 } };
    expect(goalProgress(fixed, counts(), TUESDAY, TUESDAY, plan)).toMatchObject({ newPerDay: 4, newLeft: 4, due: 15 });
  });

  it("goes by the date a level is expected on, and is over once most cards are on it", () => {
    const mature: StudyGoal = { ...goal, level: "mature", targetDate: "2027-02-20", minutes: 30 };
    const later = { ...plan, date: "2027-02-24" };
    expect(goalProgress(mature, counts({ onLevel: 120 }), TUESDAY, TUESDAY, later)).toMatchObject({ date: "2027-02-24", onLevel: 120, newPerDay: 14, day: "open" });
    expect(goalProgress(mature, counts({ onLevel: 431 }), TUESDAY, TUESDAY, later).day).toBe("open");
    expect(goalProgress(mature, counts({ onLevel: 432 }), TUESDAY, TUESDAY, later).day).toBe("passed");
    const share = (levelShare: number, onLevel: number) => goalProgress({ ...mature, levelShare }, counts({ onLevel }), TUESDAY, TUESDAY, later).day;
    expect([share(0.5, 239), share(0.5, 240), share(1, 479), share(1, 480)]).toEqual(["open", "passed", "open", "passed"]);
    // A date that went by before the plan was worked out again ends nothing.
    expect(goalProgress(mature, counts(), "2027-03-02", TUESDAY, later)).toMatchObject({ daysLeft: 1, day: "open" });
  });

  it("covers only the first cards when the goal says so", () => {
    expect(goalProgress({ ...goal, cards: 200 }, counts(), TUESDAY, TUESDAY)).toMatchObject({ cards: 200, seen: 170, total: 480, newPerDay: 1 });
  });

  it("still offers the due cards on the date, and is over the day after", () => {
    expect(goalProgress(goal, counts({ seen: 480 }), "2027-02-12", TUESDAY)).toMatchObject({ daysLeft: 0, day: "open", newLeft: 0, due: 22 });
    expect(goalProgress(goal, counts({ seen: 480 }), "2027-02-13", TUESDAY)).toMatchObject({ day: "passed", missed: 0, next: null });
  });
});

describe("today's part of a goal", () => {
  it("counts what is done out of the whole day, and starts what is left", () => {
    const fresh = goalProgress(goal, counts(), TUESDAY, TUESDAY);
    expect(fresh).toMatchObject({ done: 0, today: 32 });
    expect(goalShare(fresh)).toBe(0);
    expect(sessionOf(fresh)).toEqual({
      newCards: 10,
      dueCards: 22,
      lateCards: 0,
      lateBefore: LATE_BEFORE,
      order: ["due", "late", "new"],
      decks: "together",
      since: goal.modified,
    });
    const half = goalProgress(goal, counts({ seen: 174, studied: studied(4), done: 16, due: 10 }), TUESDAY, TUESDAY);
    expect(half).toMatchObject({ done: 16, today: 32, newLeft: 6 });
    expect(goalShare(half)).toBe(0.5);
    expect(sessionOf(half)).toMatchObject({ newCards: 6, dueCards: 10 });
  });

  it("goes on to the next study day's new cards once today is done", () => {
    const done = goalProgress(goal, counts({ seen: 180, studied: studied(10), done: 32, due: 0 }), TUESDAY, TUESDAY);
    expect(goalShare(done)).toBe(1);
    expect(sessionOf(done)).toMatchObject({ newCards: done.next?.fresh, dueCards: 0, lateCards: 0 });
    expect(done.next?.fresh).toBeGreaterThan(0);
  });

  it("offers the next part and the due cards on a day off, and counts neither as today's", () => {
    const saturday = goalProgress(goal, counts({ done: 3 }), "2026-12-26", TUESDAY);
    expect(saturday).toMatchObject({ day: "off", done: 3, today: 3 });
    expect(goalShare(saturday)).toBe(0);
    expect(sessionOf(saturday)).toMatchObject({ newCards: saturday.next?.fresh, dueCards: 22 });
  });

  it("has nothing to start once the date is over, or with every card seen and none due", () => {
    const over = goalProgress(goal, counts({ seen: 240 }), "2027-02-13", TUESDAY);
    expect(sessionOf(over)).toBeNull();
    expect(goalShare(over)).toBe(0.5);
    expect(sessionOf(goalProgress(goal, counts({ seen: 480, due: 0, studied: studied(0, 9), done: 9 }), TUESDAY, TUESDAY))).toBeNull();
  });
});

describe("a goal's session", () => {
  it("carries how the goal fills its days", () => {
    const own: StudyGoal = { ...goal, fill: { ...DEFAULT_GOAL_FILL, order: ["due", "new", "late"], together: false, newOrder: "random" } };
    expect(sessionOf(goalProgress(own, counts({ late: 20 }), TUESDAY, TUESDAY), own)).toMatchObject({
      lateCards: 2,
      order: ["due", "new", "late"],
      decks: "apart",
      newOrder: "random",
    });
  });
});

describe("every goal together", () => {
  const entry = (scope: string, decks: { id: string; done: number; due: number }[], newLeft: number, more: Partial<GoalEntry> = {}): GoalEntry => {
    const sum = (of: "done" | "due") => decks.reduce((n, deck) => n + deck[of], 0);
    const base = goalProgress({ ...goal, scope }, counts({ due: sum("due"), done: sum("done") }), TUESDAY, TUESDAY);
    const left = newLeft + base.due;
    return {
      ...base,
      goal: { ...goal, scope },
      name: scope,
      kind: "deck",
      course: null,
      deckIds: decks.map((deck) => deck.id),
      lateBefore: LATE_BEFORE,
      change: null,
      decksToday: decks,
      newLeft,
      today: base.done + left,
      day: left > 0 ? "open" : "done",
      minutes: left / 4,
      ...more,
    };
  };
  const a = { id: "a", done: 6, due: 4 };
  const b = { id: "b", done: 2, due: 8 };

  it("adds up goals on different decks, finished ones included", () => {
    expect(goalsToday([entry("deck:a", [a], 10), entry("deck:b", [b], 0)])).toEqual({ done: 8, today: 30, minutes: 5.5 });
    expect(goalsToday([entry("deck:a", [a], 10), entry("deck:c", [{ id: "c", done: 5, due: 0 }], 0)])).toMatchObject({ done: 11, today: 25 });
  });

  it("counts a deck once when a goal around it covers it too", () => {
    const inner = entry("deck:a", [a], 5);
    expect(goalsToday([entry("folder:Uni", [a, b], 12), inner])).toEqual({ done: 8, today: 8 + 12 + 12, minutes: 6 });
    // The deck alone takes in more new cards than the folder asks for.
    expect(goalsToday([entry("folder:Uni", [a, b], 3), inner])).toMatchObject({ done: 8, today: 8 + 12 + 5 });
  });

  it("leaves out days off and passed goals, and gives no time while one is unknown", () => {
    const rest = entry("deck:b", [b], 4, { day: "off" });
    expect(goalsToday([entry("deck:a", [a], 10), rest, entry("deck:c", [b], 1, { day: "passed" })])).toMatchObject({ done: 6, today: 20 });
    expect(goalsToday([rest])).toEqual({ done: 0, today: 0, minutes: 0 });
    expect(goalsToday([entry("deck:a", [a], 10), entry("deck:b", [b], 4, { minutes: null })]).minutes).toBeNull();
  });
});
