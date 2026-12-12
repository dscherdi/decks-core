import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { packHistories, type CardHistory, type PackedHistories } from "../src/algorithm/fsrs-training-data";
import { createWasmTrainer } from "../src/services/fsrs-wasm-trainer";
import type { WeightModel, WeightTrainer } from "../src/services/FsrsOptimizationService";
import type { ReviewRecord } from "./loadDataset";
import { cardsOf, exactGapDays } from "./replayEngine";

export interface CompiledTrainer {
  trainer: WeightTrainer;
  build: "simd" | "baseline";
}

// The bundles run from benchmark/.bundle; the modules live in the package's assets/.
const ASSETS_DIR = resolve(__dirname, "../../assets");

function wasmBytes(dir: string, file: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(join(dir, file)));
}

/** The SIMD build when the runtime accepts it, else the baseline build. */
export async function loadCompiledTrainer(dir = ASSETS_DIR): Promise<CompiledTrainer> {
  const simd = wasmBytes(dir, "fsrs-trainer-simd.wasm");
  if (WebAssembly.validate(simd)) {
    try {
      return { trainer: await createWasmTrainer(simd), build: "simd" };
    } catch {
      // Fall through to the baseline build.
    }
  }
  return { trainer: await createWasmTrainer(wasmBytes(dir, "fsrs-trainer.wasm")), build: "baseline" };
}

function studyGapDays(r: ReviewRecord): number {
  return Number.isFinite(r.elapsedDays) ? Math.max(0, r.elapsedDays) : 0;
}

/** The first `end` reviews as trainer input: whole study days for FSRS-6, exact gaps for FSRS-7. */
export function trainingHistories(sorted: readonly ReviewRecord[], end: number, model: WeightModel): PackedHistories {
  const gap = model === "fsrs-7" ? exactGapDays : studyGapDays;
  const histories: CardHistory[] = cardsOf(sorted, end).map((reviews) => ({
    cardId: reviews[0].review.cardId,
    startDay: reviews[0].review.dayOffset,
    reviews: reviews.map(({ review }, i) => ({ rating: review.rating, deltaDays: i === 0 ? 0 : gap(review) })),
  }));
  return packHistories(histories);
}
