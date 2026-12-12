import { strict as assert } from "node:assert";
import { FSRS } from "../src/algorithm/fsrs";
import { replayUser, type PredictionRecord } from "./replayEngine";
import { computeMetrics, type BenchmarkMetrics } from "./metrics";
import type { UserData, ReviewRecord } from "./loadDataset";
import { formatReport, runOnUsers, type RunResult, type SeriesReport } from "./runBenchmark";

const DAY_SECONDS = 86400;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function rateRemembered(u: number): 2 | 3 | 4 {
  return u < 0.15 ? 2 : u < 0.85 ? 3 : 4;
}

/** Synthetic learner: exponential forgetting per card, timestamps in seconds, same-day steps after a lapse. */
function buildSyntheticUser(userId: number, numCards: number, seed: number): UserData {
  const rand = rng(seed);
  const growth = 1.5 + rand();
  const reviews: { at: number; record: ReviewRecord }[] = [];
  for (let c = 0; c < numCards; c++) {
    const cardId = `c${userId}_${c}`;
    let t = Math.floor(rand() * 30) * DAY_SECONDS + Math.floor((8 + rand() * 10) * 3600);
    let stability = 0.5 + rand() * 2;
    let prevT = -1;
    const numReviews = 3 + Math.floor(rand() * 12);
    for (let r = 0; r < numReviews; r++) {
      const day = Math.floor(t / DAY_SECONDS);
      const elapsedSeconds = prevT < 0 ? -1 : t - prevT;
      const elapsedDays = prevT < 0 ? -1 : day - Math.floor(prevT / DAY_SECONDS);
      const recall = prevT < 0 ? 0.8 : Math.pow(0.9, elapsedSeconds / DAY_SECONDS / stability);
      const remembered = rand() < recall;
      const rating = remembered ? rateRemembered(rand()) : 1;
      reviews.push({ at: t, record: { cardId, dayOffset: day, rating, elapsedDays, elapsedSeconds } });
      prevT = t;
      stability = remembered ? stability * (growth + rand()) : Math.max(0.2, stability * 0.3);
      const gap =
        rating === 1 || (r === 0 && rating === 2)
          ? 600 + Math.floor(rand() * 1800)
          : Math.max(1, Math.round(stability * (0.6 + 0.8 * rand()))) * DAY_SECONDS +
            Math.floor((rand() - 0.5) * 4 * 3600);
      t += gap;
    }
  }
  reviews.sort((a, b) => a.at - b.at);
  return { userId, reviews: reviews.map((r) => r.record) };
}

function assertSane(name: string, m: BenchmarkMetrics): void {
  assert.ok(m.count > 0, `${name}: no predictions`);
  assert.ok(m.logLoss > 0 && m.logLoss < 2, `${name}: LogLoss out of envelope: ${m.logLoss}`);
  assert.ok(m.rmseBins >= 0 && m.rmseBins < 1, `${name}: RMSE-bins out of range: ${m.rmseBins}`);
  assert.ok(m.auc >= 0 && m.auc <= 1, `${name}: AUC out of range: ${m.auc}`);
  assert.ok(m.meanPredicted > 0 && m.meanPredicted < 1, `${name}: mean R out of range: ${m.meanPredicted}`);
}

function series(result: RunResult, id: string): SeriesReport {
  const found = result.series.find((s) => s.id === id);
  assert.ok(found, `missing series ${id}; have ${result.series.map((s) => s.id).join(", ")}`);
  return found;
}

function legacyFsrs6(users: UserData[]): void {
  const fsrs = new FSRS({ profile: "STANDARD", requestRetention: 0.9 });
  const allPredictions: PredictionRecord[] = [];
  for (const user of users) allPredictions.push(...replayUser(user, fsrs, { includeSameDay: false }));
  const metrics = computeMetrics(allPredictions);
  console.log("== FSRS-6 replay (legacy path) ==");
  console.log(`predictions:      ${metrics.count}`);
  console.log(`mean predicted R: ${metrics.meanPredicted.toFixed(4)}`);
  console.log(`mean actual y:    ${metrics.meanActual.toFixed(4)}`);
  console.log(`LogLoss:          ${metrics.logLoss.toFixed(4)}`);
  console.log(`RMSE(bins):       ${metrics.rmseBins.toFixed(4)}`);
  console.log(`AUC:              ${metrics.auc.toFixed(4)}`);
  console.log(`bins:             ${metrics.bins.length}`);
  assert.ok(metrics.count > 100, `too few predictions: ${metrics.count}`);
  assertSane("legacy FSRS-6", metrics);
}

async function compareDefaults(users: UserData[]): Promise<void> {
  const result = await runOnUsers(users, users.length, {
    model: "both",
    includeSameDay: true,
    train: false,
    trainer: "wasm",
    kfold: 1,
  });
  console.log("\n== FSRS-6 vs FSRS-7, default weights, --include-same-day ==");
  console.log(formatReport(result));

  const six = series(result, "fsrs-6/default");
  const seven = series(result, "fsrs-7/default");
  const sevenAll = series(result, "fsrs-7/default/all");
  for (const s of [six, seven, sevenAll]) assertSane(s.label, s.metrics);
  assert.equal(six.metrics.count, seven.metrics.count, "models scored different reviews");
  assert.ok(sevenAll.metrics.count > seven.metrics.count, "no same-day reviews were scored");
  assert.equal(result.gaps.withSeconds, result.gaps.total, "synthetic gaps should all carry seconds");
  assert.equal(result.usersProcessed, users.length);
  assert.equal(result.winRates.length, 1);
  assert.equal(result.winRates[0].users, users.length);
  for (const model of ["fsrs-6", "fsrs-7"] as const) {
    const t = result.timing[model];
    assert.ok(t && Number.isFinite(t.msPer100kReviews) && t.msPer100kReviews > 0, `${model}: no replay timing`);
  }
}

async function compareTrained(users: UserData[], kfold: number, trainer: "wasm" | "ts"): Promise<void> {
  const result = await runOnUsers(users, users.length, {
    model: "both",
    includeSameDay: true,
    train: true,
    trainer,
    kfold,
  });
  const split = kfold >= 2 ? `${kfold}-fold` : "80/20";
  console.log(`\n== FSRS-6 vs FSRS-7, default vs trained, ${split}, FSRS-6 trainer ${trainer} ==`);
  console.log(formatReport(result));

  assert.ok(result.compiledTrainer, "compiled trainer not loaded");
  assert.equal(result.usersTrained, users.length, `training skipped users: ${JSON.stringify(result.foldSkips)}`);
  const ids = ["fsrs-6/default", "fsrs-6/trained", "fsrs-7/default", "fsrs-7/trained", "fsrs-7/default/all", "fsrs-7/trained/all"];
  const counts = new Set<number>();
  for (const id of ids) {
    const s = series(result, id);
    assertSane(s.label, s.metrics);
    if (!s.allReviews) counts.add(s.metrics.count);
  }
  assert.equal(counts.size, 1, "default and trained series scored different reviews");
  const headToHead = result.winRates.find((w) => w.candidate === "fsrs-7/trained" && w.baseline === "fsrs-6/trained");
  assert.ok(headToHead && headToHead.users === users.length, "no trained FSRS-7 vs FSRS-6 win rate");
  for (const model of ["fsrs-6", "fsrs-7"] as const) {
    const t = result.timing[model]?.trainMsPerUser;
    assert.ok(t && t.mean > 0, `${model}: no training time`);
  }
}

async function main(): Promise<void> {
  const users: UserData[] = [];
  for (let u = 1; u <= 20; u++) users.push(buildSyntheticUser(u, 25, u * 7919));
  legacyFsrs6(users);
  await compareDefaults(users);

  const larger: UserData[] = [];
  for (let u = 1; u <= 4; u++) larger.push(buildSyntheticUser(100 + u, 300, u * 104729));
  await compareTrained(larger, 1, "wasm");
  await compareTrained([buildSyntheticUser(200, 40, 4241)], 2, "ts");

  console.log("\nsmoke OK");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
