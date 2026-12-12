import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createWasmTrainer } from "../fsrs-wasm-trainer";
import { FSRS } from "../../algorithm/fsrs";
import { clampFsrs7Weights, FSRS7_DEFAULT_WEIGHTS, validateFsrs7Weights } from "../../algorithm/fsrs7";
import { cardHistories, packHistories, type PackedHistories, type TrainingLog } from "../../algorithm/fsrs-training-data";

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

/** Like `simulate`, with learning steps on a card's first day and relearning on the day of a lapse. */
function simulateWithSteps(cards: number, reviews: number): TrainingLog[] {
  let seed = 11;
  const random = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const logs: TrainingLog[] = [];
  for (let c = 0; c < cards; c++) {
    let time = Date.UTC(2025, 0, 1) + c * 3_600_000;
    let stability = 0;
    let state = "new";
    for (let i = 0; i < reviews; i++) {
      const sameDay = state === "learning" || state === "relearning";
      const recalled = random() < (i === 0 ? 0.7 : sameDay ? 0.85 : 0.9);
      const rating = !recalled ? 1 : random() < 0.1 ? 2 : random() < 0.9 ? 3 : 4;
      logs.push({ flashcardId: `c${c}`, reviewedAt: new Date(time).toISOString(), rating, oldState: state });
      if (!recalled) {
        state = i === 0 || state === "learning" ? "learning" : "relearning";
        stability = Math.max(0.5, stability * 0.3);
        time += (10 + Math.floor(random() * 20)) * 60_000;
      } else {
        state = "review";
        stability = Math.max(1, (stability || 1) * 2.4);
        time += Math.round(stability * (0.8 + 0.4 * random()) * 86_400_000);
      }
    }
  }
  return logs;
}

interface EvaluateExports {
  memory: WebAssembly.Memory;
  fsrs_alloc(len: number): number;
  fsrs_evaluate_histories(...args: number[]): number;
}

function isEvaluateExports(exports: WebAssembly.Exports): exports is WebAssembly.Exports & EvaluateExports {
  return exports.memory instanceof WebAssembly.Memory && typeof exports.fsrs_alloc === "function" && typeof exports.fsrs_evaluate_histories === "function";
}

/** Scores `params` straight through the module's export; returns its status and how many items it scored. */
async function evaluateDirect(bytes: ArrayLike<number>, histories: PackedHistories, params: number[], flags: number): Promise<{ status: number; items: number }> {
  let items = 0;
  const imports = { env: { fsrs_progress: (_phase: number, _current: number, total: number) => ((items = total), 1), fsrs_log: () => {} } };
  const { instance } = await WebAssembly.instantiate(new Uint8Array(bytes), imports);
  const { exports } = instance;
  if (!isEvaluateExports(exports)) throw new Error("not the trainer module");
  const copy = (array: ArrayBufferView): number => {
    const ptr = exports.fsrs_alloc(Math.max(1, array.byteLength));
    new Uint8Array(exports.memory.buffer, ptr, array.byteLength).set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return ptr;
  };
  const [lengths, ratings, deltas, startDays, paramsPtr, out] = [
    histories.lengths, histories.ratings, histories.deltas, histories.startDays, Float32Array.from(params), new Float32Array(2),
  ].map(copy);
  const status = exports.fsrs_evaluate_histories(
    lengths, histories.lengths.length, ratings, deltas, histories.ratings.length, startDays, paramsPtr, params.length, out, flags
  );
  return { status, items };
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

  it("trains 34 FSRS-7 weights from exact histories with same-day reviews and scores them", async () => {
    const trainer = await createWasmTrainer(bytes);
    const histories = packHistories(cardHistories(simulateWithSteps(300, 10), { exact: true }));
    expect(Array.from(histories.deltas).some((gap) => gap > 0 && gap < 1)).toBe(true);
    const fractions: number[] = [];
    const result = await trainer.train(histories, (f) => fractions.push(f), undefined, "fsrs-7");
    expect(result.weights).toHaveLength(34);
    expect(result.weights.every(Number.isFinite)).toBe(true);
    expect(result.weights).not.toEqual(FSRS7_DEFAULT_WEIGHTS.map(Math.fround));
    expect(validateFsrs7Weights(clampFsrs7Weights(result.weights))).toBe(true);
    expect(result.beforeLogLoss).toBeGreaterThan(0);
    expect(result.afterLogLoss).toBeLessThanOrEqual((result.beforeLogLoss ?? 0) + 1e-3);
    expect(fractions.at(-1)).toBeCloseTo(1, 5);

    const scored = await trainer.train(histories, undefined, [...FSRS7_DEFAULT_WEIGHTS], "fsrs-7");
    expect(scored.beforeLogLoss).toBeCloseTo(result.beforeLogLoss ?? 0, 6);
    const wrongCount = await trainer.train(histories, undefined, [...FSRS7_DEFAULT_WEIGHTS].slice(0, 21), "fsrs-7");
    expect(wrongCount.beforeLogLoss).toBeUndefined();
  });

  it("scores every review after a card's first under FSRS-7, same-day ones too, but only day-or-more gaps under FSRS-6", async () => {
    const minutes = (m: number): number => m / 1440;
    const histories = packHistories([
      { cardId: "a", startDay: 20000, reviews: [{ rating: 1, deltaDays: 0 }, { rating: 3, deltaDays: minutes(10) }, { rating: 3, deltaDays: 1.5 }, { rating: 1, deltaDays: minutes(120) }] },
      { cardId: "b", startDay: 20001, reviews: [{ rating: 3, deltaDays: 0 }, { rating: 3, deltaDays: 3 }] },
      { cardId: "c", startDay: 20002, reviews: [{ rating: 4, deltaDays: 0 }] },
    ]);
    expect(await evaluateDirect(bytes, histories, [], 4)).toEqual({ status: 0, items: 4 });
    expect(await evaluateDirect(bytes, histories, [], 0)).toEqual({ status: 0, items: 2 });
    expect((await evaluateDirect(bytes, histories, [...FSRS7_DEFAULT_WEIGHTS], 4)).status).toBe(0);
    expect((await evaluateDirect(bytes, histories, [...FSRS7_DEFAULT_WEIGHTS], 0)).status).toBe(4);
    expect((await evaluateDirect(bytes, histories, [...FSRS7_DEFAULT_WEIGHTS].slice(0, 21), 4)).status).toBe(4);
  });

  it("refuses malformed histories", async () => {
    const trainer = await createWasmTrainer(bytes);
    const bad = { lengths: Uint32Array.of(3), startDays: Float64Array.of(0), ratings: Uint8Array.of(3, 9, 3), deltas: Float32Array.of(0, 1, 2) };
    await expect(trainer.train(bad)).rejects.toMatchObject({ status: 1 });
  });
});
