import { goalProgress, goalSession, goalShare, goalsToday, type GoalCounts, type GoalEntry } from "../goal-progress";
import type { StudyGoal } from "../study-goal";

const goal: StudyGoal = {
  scope: "deck:a",
  targetDate: "2027-02-12",
  studyDays: [1, 2, 3, 4, 5],
  minutes: null,
  cards: null,
  modified: "2026-12-22T09:00:00.000Z",
};

const counts = (more: Partial<GoalCounts> = {}): GoalCounts => ({
  total: 480,
  seen: 170,
  learnedToday: 0,
  studiedToday: false,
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
      next: { days: 1, newCards: 10, due: 45 },
    });
  });

  it("counts down as cards are learned and is done at the end", () => {
    const part = goalProgress(goal, counts({ seen: 174, learnedToday: 4, studiedToday: true, due: 6 }), TUESDAY, TUESDAY);
    expect(part).toMatchObject({ newPerDay: 10, newLeft: 6, day: "open", seen: 174 });
    const done = goalProgress(goal, counts({ seen: 180, learnedToday: 10, studiedToday: true, due: 0 }), TUESDAY, TUESDAY);
    expect(done).toMatchObject({ newLeft: 0, day: "done", status: "onTrack", next: { days: 1 } });
  });

  it("asks for nothing on a day off, and names the next study day", () => {
    const saturday = goalProgress(goal, counts(), "2026-12-26", TUESDAY);
    expect(saturday).toMatchObject({ day: "off", newLeft: 0, next: { days: 2 } });
  });

  it("says how many study days were missed and what the pace was", () => {
    // Studied on Thursday 14 January, then nothing on Friday or Monday.
    const late = goalProgress(goal, counts({ seen: 350, lastStudied: "2027-01-14", late: 73, due: 24 }), "2027-01-19", TUESDAY);
    expect(late).toMatchObject({ missed: 2, status: "missed", newPerDay: 9, paceBefore: 8 });
  });

  it("counts nothing missed since a change to the goal", () => {
    expect(goalProgress(goal, counts({ lastStudied: "2026-12-10" }), "2027-01-19", "2027-01-18").missed).toBe(0);
  });

  it("keeps to the simulated pace when the time is too little", () => {
    const plan = { pace: 4, unseen: 192, minutesForAll: 18.2, secondsPerCard: 17, remembered: 0.55 };
    const short = goalProgress({ ...goal, minutes: 10 }, counts(), TUESDAY, TUESDAY, plan);
    expect(short).toMatchObject({ newPerDay: 4, newLeft: 4, status: "tooLittleTime", unseen: 192, minutesForAll: 18.2 });
    expect(short.minutes).toBeCloseTo((26 * 17) / 60);
    // Without a limit the same simulation changes nothing.
    expect(goalProgress(goal, counts(), TUESDAY, TUESDAY, plan)).toMatchObject({ newPerDay: 10, status: "onTrack", unseen: 0 });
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
    expect(goalSession(fresh)).toEqual({ newCards: 10, reviews: 22 });
    const half = goalProgress(goal, counts({ seen: 174, learnedToday: 4, studiedToday: true, done: 16, due: 10 }), TUESDAY, TUESDAY);
    expect(half).toMatchObject({ done: 16, today: 32, newLeft: 6 });
    expect(goalShare(half)).toBe(0.5);
    expect(goalSession(half)).toEqual({ newCards: 6, reviews: 10 });
  });

  it("goes on to the next study day's new cards once today is done", () => {
    const done = goalProgress(goal, counts({ seen: 180, learnedToday: 10, studiedToday: true, done: 32, due: 0 }), TUESDAY, TUESDAY);
    expect(goalShare(done)).toBe(1);
    expect(goalSession(done)).toEqual({ newCards: done.next?.newCards, reviews: 0 });
    expect(done.next?.newCards).toBeGreaterThan(0);
  });

  it("offers the next part and the due cards on a day off, and counts neither as today's", () => {
    const saturday = goalProgress(goal, counts({ done: 3 }), "2026-12-26", TUESDAY);
    expect(saturday).toMatchObject({ day: "off", done: 3, today: 3 });
    expect(goalShare(saturday)).toBe(0);
    expect(goalSession(saturday)).toEqual({ newCards: saturday.next?.newCards, reviews: 22 });
  });

  it("has nothing to start once the date is over, or with every card seen and none due", () => {
    const over = goalProgress(goal, counts({ seen: 240 }), "2027-02-13", TUESDAY);
    expect(goalSession(over)).toBeNull();
    expect(goalShare(over)).toBe(0.5);
    expect(goalSession(goalProgress(goal, counts({ seen: 480, due: 0, studiedToday: true, done: 9 }), TUESDAY, TUESDAY))).toBeNull();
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
