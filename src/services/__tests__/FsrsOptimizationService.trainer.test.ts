import { FsrsOptimizationService, type WeightTrainer } from "../FsrsOptimizationService";
import { FSRS_WEIGHTS_STANDARD } from "../../algorithm/fsrs-weights";
import type { IDatabaseService } from "../../database/DatabaseService.interface";
import type { ReviewLog } from "../../database/types";
import type { PackedHistories } from "../../algorithm/fsrs-training-data";

function logs(cards: number, perCard: number): ReviewLog[] {
  const out: ReviewLog[] = [];
  for (let card = 0; card < cards; card++) {
    for (let i = 0; i < perCard; i++) {
      const day = i === 0 ? 0 : 2 ** i;
      out.push({
        flashcardId: `c${card}`,
        reviewedAt: new Date(Date.UTC(2026, 0, 1 + day)).toISOString(),
        rating: (card + i) % 7 === 0 ? 1 : 3,
        ratingLabel: (card + i) % 7 === 0 ? "again" : "good",
        elapsedDays: day,
        oldState: i === 0 ? "new" : "review",
      } as ReviewLog);
    }
  }
  return out;
}

function service(history: ReviewLog[], trainer: WeightTrainer): FsrsOptimizationService {
  const db = { getReviewLogsForTraining: async () => history } as unknown as IDatabaseService;
  return new FsrsOptimizationService(db, undefined, trainer);
}

describe("training with an injected trainer", () => {
  it("hands the trainer packed histories and scores its weights", async () => {
    let seen: PackedHistories | null = null;
    const trained = FSRS_WEIGHTS_STANDARD.map((w, i) => (i === 20 ? 0.3 : w));
    const trainer: WeightTrainer = {
      train: async (histories, onProgress) => {
        seen = histories;
        onProgress?.(0.5);
        return { weights: trained };
      },
    };
    const steps: number[] = [];
    const result = await service(logs(30, 5), trainer).run((p) => steps.push(p.step));
    expect(seen!.lengths.length).toBe(30);
    expect(seen!.ratings.length).toBe(150);
    expect(steps).toEqual([50]);
    expect(result.ok).toBe(true);
    expect(result.cardsTrained).toBe(30);
    expect(result.weights[20]).toBeCloseTo(0.3, 6);
    expect(Number.isFinite(result.beforeLogLoss) && Number.isFinite(result.afterLogLoss)).toBe(true);
  });

  it("does not train on too little history", async () => {
    const trainer: WeightTrainer = { train: async () => { throw new Error("should not train"); } };
    const result = await service(logs(3, 5), trainer).run();
    expect(result.ok).toBe(false);
    expect(result.weights).toEqual(FSRS_WEIGHTS_STANDARD);
  });
});
