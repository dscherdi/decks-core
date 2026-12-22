import { goalProgress, type GoalCounts } from "../goal-progress";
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
