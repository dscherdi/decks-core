import { FSRS7_DEFAULT_WEIGHTS, fsrs7Init, fsrs7IntervalDays, fsrs7Recall, fsrs7S90, fsrs7Step } from "../fsrs7";
import { fsrs7FromS90, fsrs7MemoryFromHistory, fsrs7Review, type MemoryReview } from "../fsrs7-memory";

const w = [...FSRS7_DEFAULT_WEIGHTS];
const DAY = 86_400_000;
const t0 = Date.UTC(2026, 0, 1, 9);

function review(rating: number, at: number, extra: Partial<MemoryReview> = {}): MemoryReview {
  return { rating, reviewedAt: at, lastReviewedAt: null, oldState: "review", oldStability: 0, oldDifficulty: 5, ...extra };
}

describe("FSRS-7 memory from review history", () => {
  it("replays reviews with their exact gaps, same-day ones included", () => {
    const reviews = [
      review(1, t0, { oldState: "new" }),
      review(3, t0 + DAY / 96),
      review(3, t0 + 3.5 * DAY),
    ];
    let expected = fsrs7Init(1, w);
    expected = fsrs7Step(expected, 1 / 96, 3, w);
    expected = fsrs7Step(expected, 3.5 - 1 / 96, 3, w);

    const memory = fsrs7MemoryFromHistory(reviews, w);
    expect(memory?.lastReviewedAt).toBe(t0 + 3.5 * DAY);
    expect(memory?.state.stabilitySlow).toBeCloseTo(expected.stabilitySlow, 10);
    expect(memory?.state.stabilityFast).toBeCloseTo(expected.stabilityFast, 10);
    expect(memory?.state.difficulty).toBeCloseTo(expected.difficulty, 10);
  });

  it("starts over when a card was reset to new", () => {
    const memory = fsrs7MemoryFromHistory(
      [review(4, t0, { oldState: "new" }), review(3, t0 + 5 * DAY), review(2, t0 + 40 * DAY, { oldState: "new" })],
      w
    );
    expect(memory?.state).toEqual(fsrs7Init(2, w));
    expect(memory?.lastReviewedAt).toBe(t0 + 40 * DAY);
  });

  it("seeds a history that begins part-way from the stability its log recorded", () => {
    const memory = fsrs7MemoryFromHistory(
      [review(3, t0 + 10 * DAY, { lastReviewedAt: t0, oldStability: 8, oldDifficulty: 6 })],
      w
    );
    const seeded = fsrs7FromS90(8, 6, w);
    expect(fsrs7S90(seeded, w)).toBeCloseTo(8, 4);
    expect(memory?.state).toEqual(fsrs7Step(seeded, 10, 3, w));
  });

  it("starts from a state an import wrote, then replays the reviews after it", () => {
    const seed: MemoryReview = { ...review(3, t0, { oldState: "new" }), seed: true, newStability: 40, newDifficulty: 6 };
    const memory = fsrs7MemoryFromHistory([seed, review(3, t0 + 12 * DAY)], w);
    const seeded = fsrs7FromS90(40, 6, w);
    expect(memory?.state).toEqual(fsrs7Step(seeded, 12, 3, w));
    expect(memory?.lastReviewedAt).toBe(t0 + 12 * DAY);
  });

  it("skips reviews it can't read and returns null with nothing to replay", () => {
    expect(fsrs7MemoryFromHistory([], w)).toBeNull();
    expect(fsrs7MemoryFromHistory([review(7, t0, { oldState: "new" })], w)).toBeNull();
    const memory = fsrs7MemoryFromHistory([review(3, t0, { oldState: "new" }), review(3, Number.NaN)], w);
    expect(memory?.state).toEqual(fsrs7Init(3, w));
  });
});

describe("one FSRS-7 review", () => {
  it("gives a new card its first state, with recall 1", () => {
    const outcome = fsrs7Review(null, 3, t0, 0.9, w);
    const init = fsrs7Init(3, w);
    expect(outcome.state).toEqual(init);
    expect(outcome.recall).toBe(1);
    expect(outcome.s90).toBeCloseTo(fsrs7S90(init, w), 10);
    expect(outcome.intervalDays).toBeCloseTo(fsrs7IntervalDays(init, 0.9, w), 10);
  });

  it("steps a reviewed card by the time since its last review", () => {
    const memory = { state: fsrs7Init(3, w), lastReviewedAt: t0 };
    const outcome = fsrs7Review(memory, 2, t0 + 6 * DAY, 0.85, w);
    expect(outcome.recall).toBeCloseTo(fsrs7Recall(memory.state, 6, w), 10);
    expect(outcome.state).toEqual(fsrs7Step(memory.state, 6, 2, w));
    expect(outcome.intervalDays).toBeCloseTo(fsrs7IntervalDays(outcome.state, 0.85, w), 10);
  });
});
