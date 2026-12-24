import { getMaxIntervalDaysForProfile, getMinMinutesForProfile } from "../../algorithm/fsrs-weights";
import { FSRS7_DEFAULT_WEIGHTS } from "../../algorithm/fsrs7";
import { planGoal, type GoalPlan, type GoalStudy } from "../goal-planner";
import { GoalSearch, sameTerms, type GoalSearchState } from "../goal-search";
import { DEFAULT_GOAL_FILL, DEFAULT_LEVEL_SHARE, EVERY_WEEKDAY, type GoalTerms } from "../study-goal";
import { DEFAULT_GRADE_SPLIT, fsrs7SimulationModel } from "../study-simulation";

const terms: GoalTerms = { targetDate: "2027-02-12", studyDays: [1, 2, 3], minutes: null, cards: null, level: null, levelShare: DEFAULT_LEVEL_SHARE, fill: DEFAULT_GOAL_FILL };
const study: GoalStudy = {
  today: "2026-12-22",
  setOn: "2026-12-22",
  now: 0.5,
  decks: [],
  grades: { first: [0.1, 0.1, 0.7, 0.1], recalled: [0.1, 0.8, 0.1] },
  secondsPerReview: null,
  total: 0,
  seen: 0,
  learnedToday: 0,
  reviewedToday: [],
  usualMinutes: null,
  longestMinutes: null,
  newOrder: "note",
};

describe("sameTerms", () => {
  it("tells any changed choice apart", () => {
    expect(sameTerms(terms, { ...terms, studyDays: [1, 2, 3] })).toBe(true);
    expect(sameTerms(terms, { ...terms, targetDate: "2027-02-13" })).toBe(false);
    expect(sameTerms(terms, { ...terms, studyDays: [1, 2] })).toBe(false);
    expect(sameTerms(terms, { ...terms, minutes: 10 })).toBe(false);
    expect(sameTerms(terms, { ...terms, cards: 100 })).toBe(false);
    expect(sameTerms(terms, { ...terms, level: "mature" })).toBe(false);
    expect(sameTerms(terms, { ...terms, fill: { ...DEFAULT_GOAL_FILL, lateDays: 7 } })).toBe(false);
  });

  it("asks for a level whatever date it was expected on", () => {
    const level: GoalTerms = { ...terms, level: "mature" };
    expect(sameTerms(level, { ...level, targetDate: "2027-03-01" })).toBe(true);
    expect(sameTerms(level, { ...level, level: "strong" })).toBe(false);
    expect(sameTerms(level, { ...level, levelShare: 0.8 })).toBe(false);
    expect(sameTerms(terms, { ...terms, levelShare: 0.8 })).toBe(true);
  });
});

describe("the plan search", () => {
  it("shows only the last terms' plan, and none once stopped", async () => {
    const shown: GoalSearchState[] = [];
    const search = new GoalSearch((state) => shown.push(state));
    const first = search.solve(study, terms);
    await Promise.all([first, search.solve(study, { ...terms, minutes: 10 })]);
    expect(shown.map((state) => state.solved?.plan.terms.minutes)).toEqual([10]);
    const later = search.solve(study, terms);
    search.stop();
    await later;
    expect(shown).toHaveLength(1);
  });

  it("shows an offered plan at once and keeps it for its own terms", async () => {
    const shown: GoalSearchState[] = [];
    const search = new GoalSearch((state) => shown.push(state));
    const plan: GoalPlan = planGoal(study, terms, 0, 1);
    search.take(plan);
    await search.solve(study, { ...terms });
    expect(shown[0]).toEqual({ solved: { plan, fits: true }, ways: null, others: null, failed: false });
    expect(shown.every((state) => state.solved?.plan === plan)).toBe(true);
  });

  it("adds a level's plan with other limits, and drops them for a date", async () => {
    const shown: GoalSearchState[] = [];
    const search = new GoalSearch((state) => shown.push(state));
    await search.solve(study, { ...terms, level: "mature", minutes: 30 });
    expect(shown[shown.length - 1].others?.map((other) => other.minutes)).toEqual([20, 45, 60]);
    await search.solve(study, terms);
    expect(shown[shown.length - 1].others).toBeNull();
  });

  it("never names a later day for a longer limit", async () => {
    const model = fsrs7SimulationModel(FSRS7_DEFAULT_WEIGHTS, 0.9, getMinMinutesForProfile("STANDARD"), getMaxIntervalDaysForProfile("STANDARD"));
    const fresh: GoalStudy = {
      ...study,
      grades: DEFAULT_GRADE_SPLIT,
      decks: [{ deck: { model, cards: [], newPerDay: [], reviewLimit: Infinity, firstDayReviewLimit: Infinity }, unseen: 60 }],
      total: 60,
    };
    for (const minutes of [15, 45]) {
      const shown: GoalSearchState[] = [];
      const search = new GoalSearch((state) => shown.push(state));
      await search.solve(fresh, { ...terms, level: "mature", minutes, studyDays: [...EVERY_WEEKDAY] });
      const { solved, others } = shown[shown.length - 1];
      const plans = [solved?.plan, ...(others ?? []).map((other) => other.plan)].flatMap((plan) => (plan ? [plan] : []));
      expect(plans).toHaveLength(4);
      const byLimit = plans.sort((a, b) => (a.terms.minutes ?? 0) - (b.terms.minutes ?? 0)).map((plan) => plan.days);
      expect(byLimit).toEqual([...byLimit].sort((a, b) => b - a));
      expect(solved?.plan.terms.minutes).toBe(minutes);
    }
  });

  it("forgets everything for a goal on other cards", async () => {
    const shown: GoalSearchState[] = [];
    const search = new GoalSearch((state) => shown.push(state));
    const waiting = search.solve(study, terms);
    search.reset();
    await waiting;
    expect(shown).toEqual([{ solved: null, ways: null, others: null, failed: false }]);
  });
});
