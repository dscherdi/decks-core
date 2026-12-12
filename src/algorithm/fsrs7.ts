// FSRS-7 dual-trace memory model, ported from ts-fsrs (MIT, Copyright (c) 2026 Open Spaced Repetition)
// and fsrs-rs model_v7.rs (BSD-3-Clause, Copyright (c) 2023, Open Spaced Repetition).

export const FSRS7_WEIGHTS_VERSION = "fsrs-7";
export const FSRS7_WEIGHT_COUNT = 34;

export const FSRS7_DEFAULT_WEIGHTS: readonly number[] = Object.freeze([
  0.1104, 2.2395, 3.9221, 11.7841, // w0-3: initial slow stability per rating
  6.1686, 0.6457, 3.6807, // w4-6: initial difficulty, difficulty change
  1.9795, 0, 1.3826, 0.7024, 0.5999, 0.8146, 0.6398, 1, // w7-14: slow trace update
  1.3207, 0.6707, 3.8668, 0.4416, 0.0934, 1.8631, 0.6162, 1.0869, // w15-22: fast trace update
  0.1567, 0.0801, 0.2421, 0.9464, // w23-26: fast and slow curve shape
  0.1433, 0.7145, 0, 0.5667, 0.3734, 0.5333, 0.3048, // w27-33: mixture weights and curve modifiers
]);

export const FSRS7_STABILITY_MIN = 0.0001;
export const FSRS7_STABILITY_MAX = 36500;
export const FSRS7_DIFFICULTY_MIN = 1;
export const FSRS7_DIFFICULTY_MAX = 10;

const INIT_STABILITY_MAX = 100;

// Box bounds per weight; clampFsrs7Weights also keeps w1 >= w0, w2 >= w1, w3 >= w2 and w26 >= w25.
export const FSRS7_LOWER_BOUNDS: readonly number[] = Object.freeze([
  FSRS7_STABILITY_MIN, FSRS7_STABILITY_MIN, FSRS7_STABILITY_MIN, FSRS7_STABILITY_MIN,
  FSRS7_DIFFICULTY_MIN, 0.001, 0.1,
  0, 0, 0.3, 0.01, 0.1, 0, 0, 1,
  0, 0, 0.5, 0.001, 0.001, 0, 0, 1,
  0.01, 0.01, 0.2, 0.5,
  0.01, 0.1, 0, 0.1, 0, 0, 0,
]);

export const FSRS7_UPPER_BOUNDS: readonly number[] = Object.freeze([
  INIT_STABILITY_MAX / 2, INIT_STABILITY_MAX, INIT_STABILITY_MAX, INIT_STABILITY_MAX,
  FSRS7_DIFFICULTY_MAX, 4, 4,
  4, 1.2, 3, 1.5, 1, 3.5, 1, 7,
  4, 2, 6, 1.5, 1, 5, 1, 7,
  0.25, 0.95, 0.85, 0.99,
  1, 1, 0.9, 1.1, 1, 0.6, 0.6,
]);

/** 1 = Again, 2 = Hard, 3 = Good, 4 = Easy. */
export type Fsrs7Rating = 1 | 2 | 3 | 4;

export interface Fsrs7MemoryState {
  stabilitySlow: number;
  stabilityFast: number;
  difficulty: number;
}

const DESIRED_RETENTION_MIN = 0.0001;
const DESIRED_RETENTION_MAX = 0.9999;
const MIN_INTERVAL_DAYS = 1 / 86400;
const LOG_MIN_INTERVAL = Math.log(MIN_INTERVAL_DAYS);
const LOG_STABILITY_MAX = Math.log(FSRS7_STABILITY_MAX);
const NEWTON_ITERATIONS = 7;
const NEWTON_TOLERANCE = 1e-3;
const BISECTION_ITERATIONS = 50;
const RECALL_EPSILON = 1e-5;

interface CurveParams {
  fastDecay: number;
  fastScale: number;
  slowDecay: number;
  slowScale: number;
  fastWeight: number;
  slowWeight: number;
  totalWeight: number;
}

interface CurvePoint {
  recall: number;
  derivative: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function roundTo8(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function assertWeights(w: readonly number[]): void {
  if (w.length !== FSRS7_WEIGHT_COUNT) {
    throw new RangeError(`FSRS-7 needs ${FSRS7_WEIGHT_COUNT} weights, got ${w.length}`);
  }
}

function assertRating(rating: number): void {
  if (rating !== 1 && rating !== 2 && rating !== 3 && rating !== 4) {
    throw new RangeError(`FSRS-7 rating must be 1-4, got ${rating}`);
  }
}

function assertFinite(value: number, name: string): void {
  if (!Number.isFinite(value)) throw new RangeError(`FSRS-7 ${name} must be finite, got ${value}`);
}

function assertState(state: Fsrs7MemoryState): void {
  assertFinite(state.stabilitySlow, "stabilitySlow");
  assertFinite(state.stabilityFast, "stabilityFast");
  assertFinite(state.difficulty, "difficulty");
}

function clampStability(value: number): number {
  return clamp(value, FSRS7_STABILITY_MIN, FSRS7_STABILITY_MAX);
}

function clampDifficulty(value: number): number {
  return clamp(value, FSRS7_DIFFICULTY_MIN, FSRS7_DIFFICULTY_MAX);
}

/** Weights clipped into the model bounds; a non-finite weight becomes its lower bound. */
export function clampFsrs7Weights(weights: readonly number[]): number[] {
  if (weights.length !== FSRS7_WEIGHT_COUNT) {
    throw new Error(`Expected ${FSRS7_WEIGHT_COUNT} weights, got ${weights.length}`);
  }
  const clipped = weights.slice();
  for (let i = 0; i < FSRS7_WEIGHT_COUNT; i++) {
    let low = FSRS7_LOWER_BOUNDS[i];
    if (i >= 1 && i <= 3) low = Math.max(low, clipped[i - 1]);
    else if (i === 26) low = Math.max(low, clipped[25]);
    const value = Number.isFinite(clipped[i]) ? clipped[i] : low;
    clipped[i] = clamp(value, low, FSRS7_UPPER_BOUNDS[i]);
  }
  return clipped;
}

/** True when there are 34 finite weights that clipping would leave unchanged. */
export function validateFsrs7Weights(weights: readonly number[]): boolean {
  if (!Array.isArray(weights) || weights.length !== FSRS7_WEIGHT_COUNT) return false;
  if (!weights.every((value) => typeof value === "number" && Number.isFinite(value))) return false;
  const clipped = clampFsrs7Weights(weights);
  return clipped.every((value, i) => value === weights[i]);
}

function initDifficultyRaw(rating: Fsrs7Rating, w: readonly number[]): number {
  return w[4] - Math.exp(w[5] * (rating - 1)) + 1;
}

function prepareFast(sFast: number, w: readonly number[]): { decay: number; scale: number } {
  const decay = -clamp(w[23] * Math.pow(sFast, w[33] - 0.3), 0.01, 0.95);
  const scale = (Math.exp(Math.min(Math.log(w[25]) / decay, 60)) - 1) / sFast;
  return { decay, scale };
}

function fastTrace(t: number, decay: number, scale: number): CurvePoint {
  const base = 1 + scale * Math.max(t, 0);
  return {
    recall: Math.pow(base, decay),
    derivative: decay * Math.pow(base, decay - 1) * scale,
  };
}

function prepareCurve(state: Fsrs7MemoryState, w: readonly number[]): CurveParams {
  const s = clampStability(state.stabilitySlow);
  const sFast = clampStability(state.stabilityFast);
  const d = clampDifficulty(state.difficulty);
  const fast = prepareFast(sFast, w);
  const slowDecay = -clamp(w[24], 0.01, 0.95);
  const slowScale = ((Math.pow(w[26], 1 / slowDecay) - 1) * Math.exp((d - 5) * (w[32] - 0.3))) / s;
  const fastWeight = w[27] * Math.pow(sFast, -w[29]);
  const slowWeight = w[28] * Math.pow(s, w[30]) * Math.exp((d - 5) * (w[31] - 0.5));
  return {
    fastDecay: fast.decay,
    fastScale: fast.scale,
    slowDecay,
    slowScale,
    fastWeight,
    slowWeight,
    totalWeight: fastWeight + slowWeight,
  };
}

function evalCurve(t: number, p: CurveParams): CurvePoint {
  const days = Math.max(t, 0);
  const fast = fastTrace(days, p.fastDecay, p.fastScale);
  const base = 1 + p.slowScale * days;
  const slow = Math.pow(base, p.slowDecay);
  const slowDerivative = p.slowDecay * Math.pow(base, p.slowDecay - 1) * p.slowScale;
  return {
    recall:
      ((p.fastWeight * fast.recall + p.slowWeight * slow) / p.totalWeight) * (1 - 2 * RECALL_EPSILON) +
      RECALL_EPSILON,
    derivative:
      ((p.fastWeight * fast.derivative + p.slowWeight * slowDerivative) / p.totalWeight) *
      (1 - 2 * RECALL_EPSILON),
  };
}

/** Memory state after a card's first review. */
export function fsrs7Init(rating: Fsrs7Rating, w: readonly number[]): Fsrs7MemoryState {
  assertWeights(w);
  assertRating(rating);
  const stability = clampStability(w[rating - 1]);
  return {
    stabilitySlow: clampStability(roundTo8(stability)),
    stabilityFast: clampStability(roundTo8(stability * 0.8)),
    difficulty: clampDifficulty(roundTo8(initDifficultyRaw(rating, w))),
  };
}

/** A state's forgetting curve prepared once, for many evaluations: recall after elapsedDays. */
export function fsrs7RecallCurve(state: Fsrs7MemoryState, w: readonly number[]): (elapsedDays: number) => number {
  assertWeights(w);
  assertState(state);
  const params = prepareCurve(state, w);
  return (elapsedDays) => evalCurve(elapsedDays, params).recall;
}

/** Probability of recall after elapsedDays (fractional; negative counts as 0). */
export function fsrs7Recall(state: Fsrs7MemoryState, elapsedDays: number, w: readonly number[]): number {
  assertWeights(w);
  assertState(state);
  assertFinite(elapsedDays, "elapsedDays");
  return evalCurve(elapsedDays, prepareCurve(state, w)).recall;
}

function nextTraceStability(
  s: number,
  d: number,
  r: number,
  rating: Fsrs7Rating,
  start: number,
  w: readonly number[]
): number {
  const fail = w[start + 3] * (Math.pow(s + 1, w[start + 4]) - 1) * Math.exp((1 - r) * w[start + 5]);
  const lapse = Math.min(s, fail);
  if (rating === 1) return lapse;
  const hardPenalty = rating === 2 ? w[start + 6] : 1;
  const easyBonus = rating === 4 ? w[start + 7] : 1;
  const increase =
    Math.exp(w[start] - 1.5) *
      (11 - d) *
      Math.pow(s, -w[start + 1]) *
      (Math.exp((1 - r) * w[start + 2]) - 1) *
      hardPenalty *
      easyBonus +
    1;
  return Math.max(lapse, s * increase);
}

/** Memory state after a review elapsedDays (fractional, 0 for same-day) after the previous one. */
export function fsrs7Step(
  state: Fsrs7MemoryState,
  elapsedDays: number,
  rating: Fsrs7Rating,
  w: readonly number[]
): Fsrs7MemoryState {
  assertWeights(w);
  assertRating(rating);
  assertState(state);
  assertFinite(elapsedDays, "elapsedDays");
  if (state.stabilitySlow <= 0 || state.stabilityFast <= 0) {
    throw new RangeError("FSRS-7 stabilities must be positive; use fsrs7Init for a first review");
  }
  const s = clampStability(state.stabilitySlow);
  const sFast = clampStability(state.stabilityFast);
  const d = clampDifficulty(state.difficulty);
  const r = evalCurve(elapsedDays, prepareCurve(state, w)).recall;
  const fast = prepareFast(sFast, w);
  const rFast = fastTrace(elapsedDays, fast.decay, fast.scale).recall;

  const stabilitySlow = nextTraceStability(s, d, r, rating, 7, w);
  let stabilityFast = nextTraceStability(sFast, d, rFast, rating, 15, w);
  if (rating === 1) stabilityFast = Math.min(stabilityFast, stabilitySlow * 0.8);

  let deltaD = -w[6] * (rating - 3);
  if (rating === 1) deltaD *= r + 0.1;
  const difficulty = 0.01 * initDifficultyRaw(4, w) + 0.99 * (d + ((10 - d) * deltaD) / 9);

  return {
    stabilitySlow: clampStability(roundTo8(stabilitySlow)),
    stabilityFast: clampStability(roundTo8(stabilityFast)),
    difficulty: clampDifficulty(roundTo8(difficulty)),
  };
}

/** Fractional days until recall falls to desiredRetention; 0 for targets at or above 0.9999. */
export function fsrs7IntervalDays(
  state: Fsrs7MemoryState,
  desiredRetention: number,
  w: readonly number[]
): number {
  assertWeights(w);
  assertState(state);
  if (!Number.isFinite(desiredRetention) || desiredRetention <= 0 || desiredRetention >= 1) {
    throw new RangeError(`FSRS-7 desired retention must be in (0, 1), got ${desiredRetention}`);
  }
  const target = clamp(desiredRetention, DESIRED_RETENTION_MIN, DESIRED_RETENTION_MAX);
  if (target >= DESIRED_RETENTION_MAX) return 0;

  const maxStability = Math.max(clampStability(state.stabilitySlow), clampStability(state.stabilityFast));
  const params = prepareCurve(state, w);

  // Newton steps in log-time, each clamped to +-4.
  let logT = Math.log(maxStability);
  for (let i = 0; i < NEWTON_ITERATIONS; i++) {
    logT = clamp(logT, LOG_MIN_INTERVAL, LOG_STABILITY_MAX);
    const t = clamp(Math.exp(logT), MIN_INTERVAL_DAYS, FSRS7_STABILITY_MAX);
    const { recall, derivative } = evalCurve(t, params);
    logT -= clamp((recall - target) / Math.min(derivative * t, -1e-12), -4, 4);
    if (!Number.isFinite(logT)) break;
  }
  const interval = clamp(Math.exp(logT), 0, FSRS7_STABILITY_MAX);
  if (Math.abs(evalCurve(interval, params).recall - target) <= NEWTON_TOLERANCE) return interval;

  let low = 0;
  let high = Math.min(Math.max(maxStability, 1), FSRS7_STABILITY_MAX);
  while (evalCurve(high, params).recall > target && high < FSRS7_STABILITY_MAX) {
    high = Math.min(high * 2, FSRS7_STABILITY_MAX);
  }
  for (let i = 0; i < BISECTION_ITERATIONS; i++) {
    const mid = (low + high) / 2;
    if (evalCurve(mid, params).recall > target) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

/** Days until recall falls to 90%. */
export function fsrs7S90(state: Fsrs7MemoryState, w: readonly number[]): number {
  return fsrs7IntervalDays(state, 0.9, w);
}
