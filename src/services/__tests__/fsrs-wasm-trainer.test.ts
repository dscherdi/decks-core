import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createWasmTrainer } from "../fsrs-wasm-trainer";
import { FSRS } from "../../algorithm/fsrs";
import { cardHistories, packHistories, type TrainingLog } from "../../algorithm/fsrs-training-data";

/** A learner on the standard curve: each review is recalled with the curve's chance, intervals as scheduled. */
function simulate(cards: number, reviews: number): TrainingLog[] {
  const fsrs = new FSRS({ requestRetention: 0.9, profile: "STANDARD" });
  let seed = 7;
  const random = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const logs: TrainingLog[] = [];
  for (let c = 0; c < cards; c++) {
    let time = Date.UTC(2025, 0, 1) + c * 3_600_000;
    let stability = 0;
    for (let i = 0; i < reviews; i++) {
      const recalled = i === 0 || random() < fsrs.forgettingCurve(Math.max(1, stability), stability || 1);
      const rating = !recalled ? 1 : random() < 0.1 ? 2 : random() < 0.9 ? 3 : 4;
      logs.push({ flashcardId: `c${c}`, reviewedAt: new Date(time).toISOString(), rating });
      stability = recalled ? Math.max(1, (stability || 1) * 2.4) : Math.max(1, stability * 0.3);
      time += Math.round(stability) * 86_400_000;
    }
  }
  return logs;
}

describe("the compiled trainer", () => {
  const bytes = readFileSync(join(__dirname, "../../../assets/fsrs-trainer.wasm"));

  it("trains 21 weights from packed histories and scores them", async () => {
    const trainer = await createWasmTrainer(bytes);
    const histories = packHistories(cardHistories(simulate(300, 8), { nextDayStartsAt: 4 }));
    const fractions: number[] = [];
    const result = await trainer.train(histories, (f) => fractions.push(f));
    expect(result.weights).toHaveLength(21);
    expect(result.weights.every(Number.isFinite)).toBe(true);
    expect(result.beforeLogLoss).toBeGreaterThan(0);
    expect(result.afterLogLoss).toBeLessThanOrEqual((result.beforeLogLoss ?? 0) + 1e-3);
    expect(fractions.at(-1)).toBeCloseTo(1, 5);
  });

  it("scores a given baseline as the before", async () => {
    const trainer = await createWasmTrainer(bytes);
    const histories = () => packHistories(cardHistories(simulate(300, 8), { nextDayStartsAt: 4 }));
    const plain = await trainer.train(histories());
    const again = await trainer.train(histories(), undefined, plain.weights);
    expect(again.beforeLogLoss).toBeCloseTo(plain.afterLogLoss ?? 0, 5);
  });

  it("refuses malformed histories", async () => {
    const trainer = await createWasmTrainer(bytes);
    const bad = { lengths: Uint32Array.of(3), startDays: Float64Array.of(0), ratings: Uint8Array.of(3, 9, 3), deltas: Float32Array.of(0, 1, 2) };
    await expect(trainer.train(bad)).rejects.toMatchObject({ status: 1 });
  });
});
