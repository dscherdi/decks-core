import { FSRS } from "../../algorithm/fsrs";
import {
  DEFAULT_GRADE_SPLIT,
  blendGradeSplit,
  simulateStudy,
  type SimulationCard,
  type SimulationDeck,
} from "../study-simulation";

const fsrs = new FSRS({ requestRetention: 0.9, profile: "STANDARD", nextDayStartsAt: 4 });

function deck(cards: SimulationCard[], overrides: Partial<SimulationDeck> = {}): SimulationDeck {
  return {
    fsrs,
    cards,
    newPerDay: [],
    reviewLimit: Infinity,
    firstDayReviewLimit: Infinity,
    ...overrides,
  };
}

const card = (dueDay: number, stability = 10, lastReview = dueDay - stability): SimulationCard => ({
  stability,
  difficulty: 5,
  lastReview,
  dueDay,
});

describe("simulateStudy", () => {
  it("gives the same result for the same seed", () => {
    const decks = [deck([card(0), card(2), card(5)], { newPerDay: [3, 3, 3, 3, 3, 3, 3, 3, 3, 3] })];
    const a = simulateStudy(decks, DEFAULT_GRADE_SPLIT, 30, { seed: 7 });
    const b = simulateStudy(decks, DEFAULT_GRADE_SPLIT, 30, { seed: 7 });
    expect(a).toEqual(b);
  });

  it("reviews every due card on its day without a limit", () => {
    const out = simulateStudy([deck([card(0), card(0), card(3)])], DEFAULT_GRADE_SPLIT, 4);
    expect(out[0].reviews).toBe(2);
    expect(out[3].reviews).toBe(1);
    expect(out.every((day) => day.backlog === 0)).toBe(true);
  });

  it("leaves due cards over the limit waiting, and works the backlog down", () => {
    const cards = Array.from({ length: 10 }, () => card(0, 30));
    const out = simulateStudy([deck(cards, { reviewLimit: 4, firstDayReviewLimit: 1 })], DEFAULT_GRADE_SPLIT, 4);
    expect(out.map((day) => day.reviews)).toEqual([1, 4, 4, 1]);
    expect(out.map((day) => day.backlog)).toEqual([9, 5, 1, 0]);
  });

  it("reviews overdue cards before today's", () => {
    const out = simulateStudy([deck([card(0, 30), card(-20, 30)], { reviewLimit: 1, firstDayReviewLimit: 1 })], DEFAULT_GRADE_SPLIT, 1);
    expect(out[0].reviews).toBe(1);
    expect(out[0].backlog).toBe(1);
  });

  it("learns the planned new cards and counts them as remembered from then on", () => {
    const out = simulateStudy([deck([], { newPerDay: [5, 0, 2] })], DEFAULT_GRADE_SPLIT, 5);
    expect(out.map((day) => day.learned)).toEqual([5, 0, 2, 0, 0]);
    expect(out[0].remembered).toBeGreaterThan(4.5);
    expect(out[4].remembered).toBeGreaterThan(out[1].remembered);
  });

  it("counts a card that isn't due in the window by its chance of recall", () => {
    const only = card(400, 50, -3);
    for (const days of [30, 200]) {
      const out = simulateStudy([deck([only])], DEFAULT_GRADE_SPLIT, days);
      for (const day of [0, 7, days - 1]) {
        expect(out[day].remembered).toBeCloseTo(fsrs.forgettingCurve(day + 3, 50), 3);
      }
    }
  });

  it("brings a forgotten card back the same day", () => {
    // Long overdue at a tiny stability: recall is close to zero, so it is graded "Again".
    const out = simulateStudy([deck([card(0, 0.1, -300)])], DEFAULT_GRADE_SPLIT, 2);
    expect(out[0].reviews).toBe(1);
    expect(out[0].repeats).toBeGreaterThan(0);
  });

  it("averages runs", () => {
    const decks = [deck([], { newPerDay: [10] })];
    const out = simulateStudy(decks, DEFAULT_GRADE_SPLIT, 1, { runs: 3 });
    expect(out[0].learned).toBe(10);
  });
});

describe("blendGradeSplit", () => {
  it("falls back to the defaults without history", () => {
    const split = blendGradeSplit([0, 0, 0, 0], [0, 0, 0]);
    DEFAULT_GRADE_SPLIT.first.forEach((p, i) => expect(split.first[i]).toBeCloseTo(p));
    DEFAULT_GRADE_SPLIT.recalled.forEach((p, i) => expect(split.recalled[i]).toBeCloseTo(p));
  });

  it("follows a long history", () => {
    const split = blendGradeSplit([0, 0, 0, 100000], [0, 100000, 0]);
    expect(split.first[3]).toBeGreaterThan(0.99);
    expect(split.recalled[1]).toBeGreaterThan(0.99);
  });
});

describe("simulateStudy over different spans", () => {
  it("gives the same early days whatever the span", () => {
    const decks = [
      deck([card(0), card(1, 3), card(4, 2)], { newPerDay: Array.from({ length: 200 }, () => 2) }),
      deck([card(2), card(0, 1, -5)], { newPerDay: Array.from({ length: 200 }, () => 1) }),
    ];
    const short = simulateStudy(decks, DEFAULT_GRADE_SPLIT, 30, { seed: 3 });
    const long = simulateStudy(decks, DEFAULT_GRADE_SPLIT, 200, { seed: 3 });
    for (let day = 0; day < 30; day++) {
      expect(long[day].reviews).toBe(short[day].reviews);
      expect(long[day].learned).toBe(short[day].learned);
    }
  });
});
