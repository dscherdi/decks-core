import type { GoalPlan, GoalStudy } from "../goal-planner";
import { GoalSearch, sameTerms, type GoalSearchState } from "../goal-search";
import type { GoalTerms } from "../study-goal";

const terms: GoalTerms = { targetDate: "2027-02-12", studyDays: [1, 2, 3], minutes: null, cards: null };
const study: GoalStudy = {
  today: "2026-12-22",
  now: 0.5,
  decks: [],
  grades: { again: 0.1, hard: 0.1, good: 0.7, easy: 0.1 },
  secondsPerReview: null,
  total: 0,
  seen: 0,
  learnedToday: 0,
  studiedToday: false,
};

describe("sameTerms", () => {
  it("tells any changed choice apart", () => {
    expect(sameTerms(terms, { ...terms, studyDays: [1, 2, 3] })).toBe(true);
    expect(sameTerms(terms, { ...terms, targetDate: "2027-02-13" })).toBe(false);
    expect(sameTerms(terms, { ...terms, studyDays: [1, 2] })).toBe(false);
    expect(sameTerms(terms, { ...terms, minutes: 10 })).toBe(false);
    expect(sameTerms(terms, { ...terms, cards: 100 })).toBe(false);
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
    const plan: GoalPlan = {
      terms, days: 52, newPerDay: 10, cards: 480, seen: 480, remembered: 450, averageMinutes: 5, busiestMinutes: 9, lastNewDate: null, weeks: [], months: [], secondsPerCard: 8,
    };
    search.take(plan);
    await search.solve(study, { ...terms });
    expect(shown[0]).toEqual({ solved: { plan, full: plan, fits: true, least: 1 }, ways: null, failed: false });
    expect(shown.every((state) => state.solved?.plan === plan)).toBe(true);
  });

  it("forgets everything for a goal on other cards", async () => {
    const shown: GoalSearchState[] = [];
    const search = new GoalSearch((state) => shown.push(state));
    const waiting = search.solve(study, terms);
    search.reset();
    await waiting;
    expect(shown).toEqual([{ solved: null, ways: null, failed: false }]);
  });
});
