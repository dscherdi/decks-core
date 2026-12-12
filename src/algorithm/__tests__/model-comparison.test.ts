import { FSRS } from "../fsrs";
import { FSRS7_DEFAULT_WEIGHTS, fsrs7Init, fsrs7IntervalDays, fsrs7Recall, fsrs7Step, type Fsrs7MemoryState } from "../fsrs7";
import type { MemoryReview } from "../fsrs7-memory";
import { compareModels } from "../model-comparison";

const w7 = [...FSRS7_DEFAULT_WEIGHTS];
const DAY = 86_400_000;
const t0 = new Date(2026, 0, 1, 10).getTime();

function review(rating: number, at: number, oldState: "new" | "review" = "review"): MemoryReview {
  return { rating, reviewedAt: at, lastReviewedAt: null, oldState, oldStability: 0, oldDifficulty: 5 };
}

// Histories whose outcomes FSRS-7 with its default weights generates, from a seeded generator.
function fsrs7Histories(cards: number, reviewsEach: number): MemoryReview[][] {
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const histories: MemoryReview[][] = [];
  for (let c = 0; c < cards; c++) {
    let at = t0 + c * 3_600_000;
    let state: Fsrs7MemoryState = fsrs7Init(3, w7);
    const history = [review(3, at, "new")];
    for (let r = 1; r < reviewsEach; r++) {
      const gap = Math.max(1, fsrs7IntervalDays(state, 0.75 + random() * 0.2, w7));
      const rating = random() < fsrs7Recall(state, gap, w7) ? 3 : 1;
      at += gap * DAY;
      history.push(review(rating, at));
      state = fsrs7Step(state, gap, rating, w7);
    }
    histories.push(history);
  }
  return histories;
}

describe("compareModels", () => {
  it("scores the model that generated the reviews better", () => {
    const result = compareModels(fsrs7Histories(400, 8), undefined, w7, 4);
    expect(result.reviews).toBe(400 * 7);
    expect(result.fsrs7LogLoss).toBeLessThan(result.fsrs6LogLoss);
  });

  it("steps same-day reviews but leaves them unscored", () => {
    const history = [review(1, t0, "new"), review(3, t0 + DAY / 48), review(3, t0 + 3 * DAY)];
    const result = compareModels([history], undefined, w7, 4);
    expect(result.reviews).toBe(1);

    const after = fsrs7Step(fsrs7Init(1, w7), 1 / 48, 3, w7);
    const p7 = fsrs7Recall(after, 3 - 1 / 48, w7);
    expect(result.fsrs7LogLoss).toBeCloseTo(-Math.log(p7), 10);
    const fsrs = new FSRS({ profile: "STANDARD", nextDayStartsAt: 4 });
    const state6 = fsrs.reviewStep(fsrs.firstReview(1), 3, 1 / 48, true);
    expect(result.fsrs6LogLoss).toBeCloseTo(-Math.log(fsrs.forgettingCurve(3 - 1 / 48, state6.stability)), 10);
  });

  it("skips histories that begin part-way until the card starts over", () => {
    const result = compareModels([[review(3, t0), review(3, t0 + 5 * DAY)]], undefined, w7, 4);
    expect(result.reviews).toBe(0);
    expect(result.fsrs6LogLoss).toBeNaN();
  });
});
