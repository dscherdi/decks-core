import { FsrsOptimizationService, type WeightModel, type WeightTrainer } from "../FsrsOptimizationService";
import { FSRS_WEIGHTS_STANDARD } from "../../algorithm/fsrs-weights";
import { FSRS7_DEFAULT_WEIGHTS, FSRS7_UPPER_BOUNDS, validateFsrs7Weights } from "../../algorithm/fsrs7";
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

/** Each card's second review comes 10 minutes after its first, the rest days apart. */
function logsWithSteps(cards: number, perCard: number): ReviewLog[] {
  return logs(cards, perCard).map((log, index) =>
    index % perCard === 1 ? { ...log, reviewedAt: new Date(Date.UTC(2026, 0, 1, 0, 10)).toISOString() } : log
  );
}

function service(history: ReviewLog[], trainer?: WeightTrainer): FsrsOptimizationService {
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

describe("FSRS-7 training with an injected trainer", () => {
  it("hands the trainer exact histories, clamps its weights and takes its losses", async () => {
    let seen: { histories: PackedHistories; baseline?: number[]; model?: WeightModel } | null = null;
    const trained = FSRS7_DEFAULT_WEIGHTS.map((w, i) => (i === 4 ? 99 : w));
    const trainer: WeightTrainer = {
      train: async (histories, _onProgress, baseline, model) => {
        seen = { histories, baseline, model };
        return { weights: trained, beforeLogLoss: 0.5, afterLogLoss: 0.4 };
      },
    };
    const result = await service(logsWithSteps(30, 5), trainer).run(undefined, undefined, "fsrs-7");
    expect(seen!.model).toBe("fsrs-7");
    expect(seen!.baseline).toBeUndefined();
    expect(seen!.histories.ratings.length).toBe(150);
    expect(seen!.histories.deltas[1]).toBeCloseTo(10 / 1440, 6);
    expect(seen!.histories.deltas[2]).toBeCloseTo(4 - 10 / 1440, 6);
    expect(result.ok).toBe(true);
    expect(result.weights).toHaveLength(34);
    expect(result.weights[4]).toBe(FSRS7_UPPER_BOUNDS[4]);
    expect(validateFsrs7Weights(result.weights)).toBe(true);
    expect([result.beforeLogLoss, result.afterLogLoss]).toEqual([0.5, 0.4]);
  });

  it("reports no losses the trainer did not give, passes a given baseline and keeps FSRS-6 the default", async () => {
    const models: (WeightModel | undefined)[] = [];
    const baselines: (number[] | undefined)[] = [];
    const trainer: WeightTrainer = {
      train: async (_histories, _onProgress, baseline, model) => {
        models.push(model);
        baselines.push(baseline);
        return { weights: model === "fsrs-7" ? [...FSRS7_DEFAULT_WEIGHTS] : [...FSRS_WEIGHTS_STANDARD] };
      },
    };
    const initial = FSRS7_DEFAULT_WEIGHTS.map((w, i) => (i === 0 ? 0.2 : w));
    const result = await service(logs(30, 5), trainer).run(undefined, { initial }, "fsrs-7");
    expect(Number.isNaN(result.beforeLogLoss) && Number.isNaN(result.afterLogLoss)).toBe(true);
    await service(logs(30, 5), trainer).run();
    expect(models).toEqual(["fsrs-7", "fsrs-6"]);
    expect(baselines[0]).toEqual(initial);
  });

  it("returns the FSRS-7 defaults on too little history", async () => {
    const trainer: WeightTrainer = { train: async () => { throw new Error("should not train"); } };
    const result = await service(logs(3, 5), trainer).run(undefined, undefined, "fsrs-7");
    expect(result.ok).toBe(false);
    expect(result.weights).toEqual(FSRS7_DEFAULT_WEIGHTS);
  });

  it("refuses FSRS-7 without a trainer, or with a baseline of the wrong size", async () => {
    await expect(service(logs(30, 5)).run(undefined, undefined, "fsrs-7")).rejects.toThrow(/FSRS-7/);
    const trainer: WeightTrainer = { train: async () => ({ weights: [...FSRS7_DEFAULT_WEIGHTS] }) };
    await expect(
      service(logs(30, 5), trainer).run(undefined, { initial: [...FSRS_WEIGHTS_STANDARD] }, "fsrs-7")
    ).rejects.toThrow(/34 weights/);
  });
});
