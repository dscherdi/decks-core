import { FSRS } from "../../algorithm/fsrs";
import { FSRS7_DEFAULT_WEIGHTS, fsrs7Init } from "../../algorithm/fsrs7";
import {
  DEFAULT_GRADE_SPLIT,
  blendGradeSplit,
  fsrs6SimulationModel,
  fsrs7SimulationModel,
  simulateStudy,
  type SimulationCard,
  type SimulationDeck,
} from "../study-simulation";

const fsrs = new FSRS({ requestRetention: 0.9, profile: "STANDARD", nextDayStartsAt: 4 });

function deck(cards: SimulationCard[], overrides: Partial<SimulationDeck> = {}): SimulationDeck {
  return {
    model: fsrs6SimulationModel(fsrs),
    cards,
    newPerDay: [],
    reviewLimit: Infinity,
    firstDayReviewLimit: Infinity,
    ...overrides,
  };
}

const card = (dueDay: number, stability = 10, lastReview = dueDay - stability): SimulationCard => ({
  state: { stability, difficulty: 5 },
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
    expect(out.map((day) => day.reviews)).toEqual([1, 4, 4, 2]);
    expect(out.map((day) => day.backlog)).toEqual([9, 5, 1, 0]);
  });

  it("reviews overdue cards before today's", () => {
    const out = simulateStudy([deck([card(0, 30), card(-20, 30)], { reviewLimit: 1, firstDayReviewLimit: 1 })], DEFAULT_GRADE_SPLIT, 1);
    expect(out[0].reviews).toBe(1);
    expect(out[0].backlog).toBe(1);
  });

  it("learns the planned new cards and counts them as remembered from the next day", () => {
    const out = simulateStudy([deck([], { newPerDay: [5, 0, 2] })], DEFAULT_GRADE_SPLIT, 5);
    expect(out.map((day) => day.learned)).toEqual([5, 0, 2, 0, 0]);
    expect(out[0].remembered).toBe(0);
    expect(out[1].remembered).toBeGreaterThan(4);
    expect(out[4].remembered).toBeGreaterThan(out[1].remembered);
  });

  it("takes the first day's recall at now and each later day's before its reviews", () => {
    const due = card(0, 10, -10);
    const out = simulateStudy([deck([due])], DEFAULT_GRADE_SPLIT, 3, { now: 0.5 });
    expect(out[0].reviews).toBe(1);
    expect(out[0].remembered).toBeCloseTo(fsrs.forgettingCurve(10.5, 10), 6);
    // Reviewed on the first day, so tomorrow starts from that review's state.
    expect(out[1].remembered).toBeGreaterThan(out[0].remembered);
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

describe("simulateStudy with FSRS-7", () => {
  const w = [...FSRS7_DEFAULT_WEIGHTS];
  const deck7 = (
    cards: SimulationCard<ReturnType<typeof fsrs7Init>>[],
    retention = 0.9,
    newPerDay: number[] = []
  ): SimulationDeck<ReturnType<typeof fsrs7Init>> => ({
    model: fsrs7SimulationModel(w, retention, 1, 36500),
    cards,
    newPerDay,
    reviewLimit: Infinity,
    firstDayReviewLimit: Infinity,
  });

  it("counts a card that isn't due on its own forgetting curve", () => {
    const state = fsrs7Init(4, w);
    const out = simulateStudy([deck7([{ state, lastReview: -3, dueDay: 400 }])], DEFAULT_GRADE_SPLIT, 10);
    const model = fsrs7SimulationModel(w, 0.9, 1, 36500);
    for (let day = 0; day < 10; day++) {
      expect(out[day].reviews).toBe(0);
      expect(out[day].remembered).toBeCloseTo(model.recall(state, day + 3), 6);
    }
  });

  it("brings cards back within the day at a high desired retention", () => {
    const newPerDay = Array.from({ length: 20 }, () => 5);
    const at90 = simulateStudy([deck7([], 0.9, newPerDay)], DEFAULT_GRADE_SPLIT, 20, { seed: 5 });
    const at97 = simulateStudy([deck7([], 0.97, newPerDay)], DEFAULT_GRADE_SPLIT, 20, { seed: 5 });
    const repeats = (days: typeof at90) => days.reduce((sum, day) => sum + day.repeats, 0);
    expect(repeats(at97)).toBeGreaterThan(repeats(at90));
    expect(at97.every((day) => day.remembered <= 100)).toBe(true);
  });

  it("simulates FSRS-6 and FSRS-7 decks side by side", () => {
    const mixed = simulateStudy(
      [deck([card(0), card(2)]), deck7([{ state: fsrs7Init(3, w), lastReview: -5, dueDay: 0 }])],
      DEFAULT_GRADE_SPLIT,
      5,
      { seed: 2 }
    );
    expect(mixed[0].reviews).toBe(2);
  });
});
