import { dateAfter, type GoalDayLoad, type GoalPlan } from "../../services/goal-planner";
import { DEFAULT_GOAL_FILL, DEFAULT_LEVEL_SHARE, EVERY_WEEKDAY } from "../../services/study-goal";
import { LOCALES } from "../../i18n/locales";
import { goalRoad, roadParts, roadView, type RoadView } from "../goal-road";

// A Tuesday.
const TODAY = "2026-12-22";
type RoadPlan = Pick<GoalPlan, "terms" | "load" | "lastNewDate" | "caughtUpDate">;

function plan(days: number, load: (day: number) => Partial<GoalDayLoad>, more: Partial<RoadPlan["terms"]> = {}): RoadPlan {
  return {
    terms: {
      targetDate: dateAfter(TODAY, days),
      studyDays: EVERY_WEEKDAY,
      minutes: null,
      cards: null,
      level: null,
      levelShare: DEFAULT_LEVEL_SHARE,
      fill: DEFAULT_GOAL_FILL,
      ...more,
    },
    load: Array.from({ length: days }, (_, day) => ({ studied: true, due: 0, late: 0, fresh: 0, ...load(day) })),
    lastNewDate: null,
    caughtUpDate: null,
  };
}
const road = (of: RoadPlan) => {
  const found = goalRoad(of, TODAY);
  if (!found) throw new Error("no chart");
  return found;
};

describe("the way to a goal's date", () => {
  it("has a bar a day, a week or a month, by how far the date is", () => {
    const bars = (days: number) => {
      const { unit, bars: all } = road(plan(days, () => ({ due: 10 })));
      return [unit, all.length];
    };
    expect(bars(14)).toEqual(["day", 14]);
    expect(bars(21)).toEqual(["day", 21]);
    expect(bars(60)).toEqual(["week", 9]);
    expect(bars(300)).toEqual(["month", 11]);
    expect(goalRoad(plan(1, () => ({ due: 10 })), TODAY)).toBeNull();
  });

  it("starts weeks on Monday and averages over the study days only", () => {
    const { bars } = road(plan(30, (day) => (day === 1 ? { studied: false } : { due: 6, fresh: day < 6 ? 6 : 0, late: day === 0 ? 5 : 0 })));
    expect(bars[0]).toMatchObject({ from: TODAY, to: "2026-12-27", due: 6, fresh: 6, late: 1, minutes: 13, longest: 17 });
    expect(bars[1]).toMatchObject({ from: "2026-12-28", to: "2027-01-03", minutes: 6 });
  });

  it("keeps a week without study days empty", () => {
    const { bars } = road(plan(30, (day) => (day >= 6 && day < 13 ? { studied: false } : { due: 6 })));
    expect(bars[1]).toMatchObject({ minutes: 0, longest: 0 });
  });

  it("draws the limit only where the days come near it", () => {
    const near = road(plan(30, () => ({ due: 28 }), { minutes: 45 }));
    expect([near.limit, near.top]).toEqual([45, 45]);
    const far = road(plan(30, () => ({ due: 10 }), { minutes: 45 }));
    expect(far.limit).toBeNull();
    expect(far.top).toBeCloseTo(11.8);
  });

  it("marks when late cards are caught up and when every card is seen", () => {
    const { marks } = road({ ...plan(40, () => ({ due: 10 })), caughtUpDate: "2026-12-30", lastNewDate: "2027-01-25" });
    expect(marks.map(({ kind, date }) => [kind, date])).toEqual([
      ["caughtUp", "2026-12-30"],
      ["seen", "2027-01-25"],
    ]);
    // 30 December is the Wednesday of the second of six weeks.
    expect(marks[0].at).toBeCloseTo((1 + 2.5 / 7) / 6);
    // Late cards done today need no mark.
    expect(road({ ...plan(40, () => ({ due: 10 })), caughtUpDate: TODAY }).marks).toEqual([]);
  });

  it("ends at the level's day", () => {
    const { marks } = road({ ...plan(40, () => ({ due: 10 }), { level: "mature" }), lastNewDate: "2027-01-25" });
    expect(marks).toEqual([{ kind: "level", date: dateAfter(TODAY, 40), at: 1 }]);
  });

  it("names the months between, apart from each other and from the date", () => {
    expect(road(plan(80, () => ({ due: 10 }))).months.map((month) => month.date)).toEqual(["2027-01-01", "2027-02-01"]);
    const long = road(plan(700, () => ({ due: 10 }))).months;
    long.slice(1).forEach((month, index) => expect(month.at - long[index].at).toBeGreaterThan(0.09));
    expect(long[long.length - 1].at).toBeLessThan(0.84);
  });

  it("stacks a bar's parts with a gap under each, and never leaves a day out", () => {
    const bar = { from: TODAY, to: TODAY, due: 20, fresh: 10, late: 10, minutes: 40, longest: 40 };
    expect(roadParts(bar, 40, 60)).toEqual([
      { kind: "late", height: 15 },
      { kind: "fresh", height: 13 },
      { kind: "due", height: 28 },
    ]);
    expect(roadParts({ ...bar, due: 1, fresh: 0.5, late: 0 }, 400, 60)).toEqual([{ kind: "due", height: 2 }]);
    expect(roadParts({ ...bar, due: 0, fresh: 0, late: 0 }, 40, 60)).toEqual([]);
  });

  it("says what each bar stands for", () => {
    const of = plan(30, (day) => (day >= 6 && day < 13 ? { studied: false } : { due: 24, fresh: 8 }), { minutes: 45 });
    const view: RoadView = JSON.parse(JSON.stringify(roadView(road(of), of, TODAY, LOCALES.en, "en")).replace(/[\u00a0\u2009]/g, " "));
    expect(view).toMatchObject({ title: "Your way to Jan 21", end: "Jan 21", limit: "At most 45" });
    expect(view.label).toMatch(/^Your way to Jan 21: Dec 22.+27, 32 min a day; Jan 18.+20, 32 min a day$/);
    expect(view.bars[1].load).toBe("No study days");
    expect(view.bars[0]).toMatchObject({ load: "32 min a day", longest: "Longest day 32 min" });
    expect(view.bars[0].parts.map(({ name, minutes }) => `${name} ${minutes}`)).toEqual(["Due cards 24 min", "New cards 8 min", "Late cards 0 min"]);
  });

  it("never shows a short day as none, nor a name right after \"Now\"", () => {
    const of = plan(835, (day) => ({ due: day === 0 ? 0.4 : 0.2 }));
    const { bars, months } = roadView(road(of), of, TODAY, LOCALES.en, "en");
    expect([bars[0].minutes, bars[0].load, bars[0].parts[1].minutes]).toEqual(["1", "1 min a day", "0 min"]);
    expect(months[0].at).toBeGreaterThan(0.14);
  });

  it("leaves a month's name out where the date at the end needs the room", () => {
    const of = plan(700, () => ({ due: 10 }));
    const months = roadView(road(of), of, TODAY, LOCALES.en, "en").months;
    expect(months[0].at).toBeGreaterThan(0.1);
    expect(months[months.length - 1].at).toBeLessThan(0.71);
  });
});
