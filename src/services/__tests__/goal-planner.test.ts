import { getMaxIntervalDaysForProfile, getMinMinutesForProfile } from "../../algorithm/fsrs-weights";
import { FSRS } from "../../algorithm/fsrs";
import { FSRS7_DEFAULT_WEIGHTS, type Fsrs7MemoryState } from "../../algorithm/fsrs7";
import {
  dateAfter,
  daysBetween,
  goalBuffer,
  goalDays,
  goalPace,
  goalWays,
  leastGoalMinutes,
  MAX_GOAL_DAYS,
  planGoal,
  solveGoal,
  weekdayOf,
  type GoalStudy,
} from "../goal-planner";
import type { GoalTerms } from "../study-goal";
import { DEFAULT_GRADE_SPLIT, fsrs6SimulationModel, fsrs7SimulationModel, type SimulationCard } from "../study-simulation";

const model = fsrs7SimulationModel(
  FSRS7_DEFAULT_WEIGHTS,
  0.9,
  getMinMinutesForProfile("STANDARD"),
  getMaxIntervalDaysForProfile("STANDARD")
);

const TUESDAY = "2026-12-22";
const WEEKDAYS = [1, 2, 3, 4, 5];

/** Cards learned over the last `span` days by someone studying Monday to Friday. */
function known(count: number, span: number): SimulationCard<Fsrs7MemoryState>[] {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const off = (day: number) => [0, 6].includes(weekdayOf(dateAfter(TUESDAY, day)));
  return Array.from({ length: count }, (_, i) => {
    let day = -Math.ceil(((i + 1) / count) * span);
    while (off(day)) day++;
    day = Math.min(day, -1);
    let grade = 3;
    let state = model.first(random() < 0.25 ? 1 : 3);
    let due = day + Math.max(1, Math.round(model.intervalMinutes(state, grade) / 1440));
    for (;;) {
      let at = due;
      while (off(at)) at++;
      if (at >= 0) break;
      grade = random() < model.recall(state, at - day) ? 3 : 1;
      state = model.step(state, grade, at - day, false);
      if (grade === 1) state = model.step(state, 3, 0.01, true);
      day = at;
      due = at + Math.max(1, Math.round(model.intervalMinutes(state, grade) / 1440));
    }
    return { state, lastReview: day, dueDay: due };
  });
}

function study(total: number, seen: number, span: number, more: Partial<GoalStudy> = {}): GoalStudy {
  return {
    today: TUESDAY,
    now: 0.5,
    decks: [
      {
        deck: { model, cards: known(seen, span), newPerDay: [], reviewLimit: Infinity, firstDayReviewLimit: Infinity },
        unseen: total - seen,
      },
    ],
    grades: DEFAULT_GRADE_SPLIT,
    secondsPerReview: 8,
    total,
    seen,
    learnedToday: 0,
    studiedToday: false,
    ...more,
  };
}

const terms = (targetDate: string, more: Partial<GoalTerms> = {}): GoalTerms => ({
  targetDate,
  studyDays: WEEKDAYS,
  minutes: null,
  cards: null,
  ...more,
});

describe("goal days", () => {
  it("counts calendar days across a clock change", () => {
    expect(daysBetween("2027-03-27", "2027-03-29")).toBe(2);
    expect(dateAfter("2026-12-31", 1)).toBe("2027-01-01");
    expect(weekdayOf(TUESDAY)).toBe(2);
  });

  it("keeps a tenth of the time free of new cards, a week at most", () => {
    expect([5, 24, 52, 300].map(goalBuffer)).toEqual([0, 2, 5, 7]);
    const { studied, newDays } = goalDays(terms("2027-02-12"), TUESDAY);
    expect(studied).toHaveLength(52);
    expect(studied.filter(Boolean)).toHaveLength(38);
    expect(newDays).toHaveLength(34);
  });

  it("uses the last days when nothing earlier is studied", () => {
    // Only Thursdays, and the one before the date falls into the slack.
    expect(goalDays({ ...terms("2027-01-01"), studyDays: [4] }, "2026-12-25").newDays).toEqual([6]);
  });

  it("has no pace without a study day before the date", () => {
    expect(goalPace({ ...terms("2026-12-24"), studyDays: [0] }, study(20, 0, 10))).toBe(0);
  });
});

describe("planGoal", () => {
  const analysis = study(480, 170, 45);

  it("spreads the unseen cards over the study days and remembers most of them", () => {
    const plan = planGoal(analysis, terms("2027-02-12"));
    expect(plan.newPerDay).toBe(10);
    expect(plan.seen).toBe(480);
    expect(plan.lastNewDate).toBe("2027-02-02");
    expect(Math.round((plan.remembered / plan.cards) * 100)).toBeGreaterThanOrEqual(92);
    expect(Math.round(plan.averageMinutes)).toBe(7);
    expect(plan.busiestMinutes).toBeGreaterThan(plan.averageMinutes);
    expect(plan.weeks).toHaveLength(8);
    expect(plan.weeks[7].newMinutes).toBe(0);
  });

  it("adds the same minutes up by month, the first and last ones in part", () => {
    const plan = planGoal(analysis, terms("2027-02-12"), undefined, 1);
    const sum = (spans: readonly { newMinutes: number; reviewMinutes: number }[]) => spans.reduce((n, span) => n + span.newMinutes + span.reviewMinutes, 0);
    expect(plan.months).toHaveLength(3);
    expect(sum(plan.months)).toBeCloseTo(sum(plan.weeks));
    // The days before 1 February are not in February's bar.
    expect(planGoal(analysis, terms("2027-02-01"), undefined, 1).months).toHaveLength(2);
  });

  it("plans up to three years ahead", () => {
    const plan = planGoal(study(300, 0, 10), terms(dateAfter(TUESDAY, MAX_GOAL_DAYS)), undefined, 1);
    expect([plan.days, plan.seen, plan.months.length]).toEqual([1096, 300, 37]);
    expect(plan.remembered / plan.cards).toBeGreaterThan(0.85);
  });

  it("learns exactly the unseen cards across several decks", () => {
    const [{ deck }] = analysis.decks;
    const three = { ...analysis, decks: [201, 7, 102].map((unseen) => ({ deck: { ...deck, cards: [] }, unseen })), total: 310, seen: 0 };
    const plan = planGoal(three, terms("2027-02-12"), undefined, 1);
    const seconds = plan.weeks.reduce((sum, week) => sum + week.newMinutes, 0) * 60;
    expect(Math.round(seconds / 8)).toBe(310);
  });

  it("keeps the day's pace after part of it was learned", () => {
    const begun = { ...analysis, seen: 176, learnedToday: 6, studiedToday: true, decks: [{ ...analysis.decks[0], unseen: 304 }] };
    expect(goalPace(terms("2027-02-12"), begun)).toBe(10);
    expect(planGoal(begun, terms("2027-02-12"), undefined, 1).seen).toBe(480);
  });

  it("plans only the first cards when asked to", () => {
    const plan = planGoal(analysis, terms("2027-02-12", { cards: 200 }), undefined, 1);
    expect([plan.cards, plan.seen, plan.newPerDay]).toEqual([200, 200, 1]);
  });

  it("still plans the reviews once every card is seen", () => {
    const plan = planGoal(study(170, 170, 45), terms("2027-02-12"), undefined, 1);
    expect([plan.newPerDay, plan.lastNewDate, plan.seen]).toEqual([0, null, 170]);
    expect(plan.averageMinutes).toBeGreaterThan(0);
  });
});

describe("solveGoal", () => {
  // Unseen cards only, on the quicker model: the search is what is tested here.
  const quick = fsrs6SimulationModel(new FSRS({ requestRetention: 0.9, profile: "STANDARD" }));
  const anatomy: GoalStudy = {
    ...study(200, 0, 20),
    decks: [{ deck: { model: quick, cards: [], newPerDay: [], reviewLimit: Infinity, firstDayReviewLimit: Infinity }, unseen: 200 }],
  };
  const tight = terms("2027-01-15", { minutes: 3 });

  it("fits without a time limit", async () => {
    const solved = await solveGoal(anatomy, terms("2027-01-15"));
    expect(solved?.fits).toBe(true);
    expect(solved?.plan.newPerDay).toBe(13);
    expect(solved?.plan.averageMinutes).toBeGreaterThan(3.5);
  });

  it("finds the highest pace that keeps to the time a day", async () => {
    const solved = await solveGoal(anatomy, tight);
    if (!solved) throw new Error("no plan");
    expect(solved.fits).toBe(false);
    expect(solved.plan.newPerDay).toBeGreaterThan(0);
    expect(Math.round(solved.plan.averageMinutes)).toBeLessThanOrEqual(3);
    expect(Math.round(planGoal(anatomy, tight, solved.plan.newPerDay + 1).averageMinutes)).toBeGreaterThan(3);
    expect(solved.plan.seen).toBeLessThan(200);
    expect(solved.full.seen).toBe(200);
  });

  it("offers more time, a later date and fewer cards, each of which fits", async () => {
    const solved = await solveGoal(anatomy, tight);
    if (!solved) throw new Error("no plan");
    const ways = await goalWays(anatomy, solved);
    const minutes = ways?.moreTime?.terms.minutes ?? 0;
    expect(minutes % 5).toBe(0);
    expect(minutes).toBeGreaterThanOrEqual(solved.full.averageMinutes);
    expect(ways?.laterDate && ways.laterDate.days).toBeGreaterThan(24);
    expect(ways?.fewerCards && ways.fewerCards.terms.cards).toBeLessThan(200);
    for (const way of [ways?.moreTime, ways?.laterDate, ways?.fewerCards]) {
      if (!way) throw new Error("a way is missing");
      expect((await solveGoal(anatomy, way.terms))?.fits).toBe(true);
    }
  });

  it("learns nothing new when the reviews alone fill the time", async () => {
    const busy = { ...study(260, 200, 20), secondsPerReview: 20 };
    const solved = await solveGoal(busy, { ...tight, targetDate: "2027-01-05", minutes: 1 }, { runs: 1 });
    if (!solved) throw new Error("no plan");
    expect(solved.plan.newPerDay).toBe(0);
    expect((await goalWays(busy, { ...solved, plan: { ...solved.plan, days: 364 } }, { runs: 1 }))?.fewerCards).toBeNull();
  });

  it("asks at least for the reviews and one new card a day", async () => {
    const slow = { ...anatomy, secondsPerReview: 200 };
    const solved = await solveGoal(slow, { ...tight, minutes: 5 });
    if (!solved) throw new Error("no plan");
    expect(solved.plan.newPerDay).toBe(0);
    expect(solved.least).toBe(Math.round(planGoal(slow, tight, 1).averageMinutes));
    expect(solved.least).toBeGreaterThan(5);
    expect(await leastGoalMinutes(slow, solved.full)).toBe(solved.least);
    const enough = await solveGoal(slow, { ...tight, minutes: solved.least });
    expect(enough?.plan.newPerDay).toBeGreaterThanOrEqual(1);
  });

  it("asks for the reviews alone once every card is seen", async () => {
    const seen = { ...study(170, 170, 45), secondsPerReview: 60 };
    const solved = await solveGoal(seen, terms("2027-02-12"), { runs: 1 });
    expect(solved?.least).toBe(Math.round(solved?.full.averageMinutes ?? 0));
  });

  it("stops once a newer search has started", async () => {
    let asked = 0;
    expect(await solveGoal(anatomy, tight, { current: () => ++asked < 3 })).toBeNull();
    expect(asked).toBe(3);
  });
});
