import type { PackedHistories } from "../algorithm/fsrs-training-data";
import type { TrainedWeights, WeightModel, WeightTrainer } from "./FsrsOptimizationService";

// Loads the trainer module built from wasm/fsrs-trainer and drives it through its C exports.

const PARAM_COUNTS: Record<WeightModel, number> = { "fsrs-6": 21, "fsrs-7": 34 };
/** After the weights: log loss and RMSE of the defaults, then of the trained weights. */
const METRIC_COUNT = 4;
const FLAG_EVALUATE = 1;
const FLAG_FSRS7 = 4;
/** Phase spans of the 0–1 progress: parsing, scoring the defaults, training, scoring the result. */
const PHASES: Record<number, [number, number]> = { 1: [0, 0.02], 2: [0.02, 0.3], 3: [0.3, 0.7], 4: [0.7, 1] };

interface TrainerExports {
  memory: WebAssembly.Memory;
  fsrs_alloc(len: number): number;
  fsrs_free(ptr: number, len: number): void;
  fsrs_evaluate_histories(
    lengths: number,
    historyCount: number,
    ratings: number,
    deltas: number,
    reviewCount: number,
    startDays: number,
    params: number,
    paramCount: number,
    out: number,
    flags: number
  ): number;
  fsrs_train_histories(
    lengths: number,
    historyCount: number,
    ratings: number,
    deltas: number,
    reviewCount: number,
    startDays: number,
    out: number,
    epochs: number,
    learningRate: number,
    flags: number
  ): number;
}

export class FsrsTrainerError extends Error {
  constructor(readonly status: number) {
    super(`FSRS trainer stopped with status ${status}`);
  }
}

function isTrainerExports(exports: WebAssembly.Exports): exports is WebAssembly.Exports & TrainerExports {
  return (
    exports.memory instanceof WebAssembly.Memory &&
    typeof exports.fsrs_alloc === "function" &&
    typeof exports.fsrs_free === "function" &&
    typeof exports.fsrs_train_histories === "function" &&
    typeof exports.fsrs_evaluate_histories === "function"
  );
}

/** A trainer over the compiled module; `source` is its bytes or a compiled module. */
export async function createWasmTrainer(
  source: BufferSource | WebAssembly.Module,
  log: (message: string) => void = () => {}
): Promise<WeightTrainer> {
  let report: ((phase: number, current: number, total: number) => void) | null = null;
  let memory: WebAssembly.Memory | null = null;
  const imports = {
    env: {
      fsrs_progress: (phase: number, current: number, total: number): number => {
        report?.(phase, current, total);
        return 1;
      },
      fsrs_log: (ptr: number, len: number): void => {
        if (memory) log(new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, len)));
      },
    },
  };
  const instance =
    source instanceof WebAssembly.Module
      ? await WebAssembly.instantiate(source, imports)
      : (await WebAssembly.instantiate(source, imports)).instance;
  const exports = instance.exports;
  if (!isTrainerExports(exports)) throw new Error("Not an FSRS trainer module");
  const wasm: TrainerExports = exports;
  memory = wasm.memory;

  const run = (
    histories: PackedHistories,
    onProgress: ((fraction: number) => void) | undefined,
    baseline: number[] | undefined,
    model: WeightModel
  ): TrainedWeights => {
    const count = PARAM_COUNTS[model];
    if (count === undefined) throw new Error(`Unknown FSRS model ${String(model)}`);
    const outLen = count + METRIC_COUNT;
    const modelFlags = model === "fsrs-7" ? FLAG_FSRS7 : 0;
    const params = Float32Array.from(baseline ?? []);
    const arrays: ArrayBufferView[] = [histories.lengths, histories.ratings, histories.deltas, histories.startDays, new Float32Array(outLen), params];
    const allocations: { ptr: number; len: number }[] = [];
    try {
      for (const array of arrays) {
        const len = Math.max(1, array.byteLength);
        const ptr = wasm.fsrs_alloc(len);
        if (!ptr) throw new Error("FSRS trainer is out of memory");
        allocations.push({ ptr, len });
        new Uint8Array(wasm.memory.buffer, ptr, array.byteLength).set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
      }
      const [lengths, ratings, deltas, startDays, out, paramsPtr] = allocations.map((a) => a.ptr);
      report = (phase, current, total) => {
        const [from, to] = PHASES[phase] ?? [0, 0];
        onProgress?.(from + (to - from) * (total ? current / total : 1));
      };
      const status = wasm.fsrs_train_histories(
        lengths, histories.lengths.length, ratings, deltas, histories.ratings.length, startDays, out, 0, 0, FLAG_EVALUATE | modelFlags
      );
      if (status !== 0) throw new FsrsTrainerError(status);
      const result = Array.from(new Float32Array(wasm.memory.buffer, out, outLen));
      let before = result[count];
      const after = result[count + 2];
      if (params.length > 0) {
        const scored = wasm.fsrs_evaluate_histories(
          lengths, histories.lengths.length, ratings, deltas, histories.ratings.length, startDays, paramsPtr, params.length, out, modelFlags
        );
        before = scored === 0 ? new Float32Array(wasm.memory.buffer, out, 1)[0] : Number.NaN;
      }
      return {
        weights: result.slice(0, count),
        beforeLogLoss: Number.isNaN(before) ? undefined : before,
        afterLogLoss: Number.isNaN(after) ? undefined : after,
      };
    } finally {
      report = null;
      for (const { ptr, len } of allocations) wasm.fsrs_free(ptr, len);
    }
  };

  return {
    train: (histories, onProgress, baseline, model = "fsrs-6") =>
      Promise.resolve().then(() => run(histories, onProgress, baseline, model)),
  };
}
