import initSqlJs, { type Database, type SqlValue } from "sql.js";
import { FSRS } from "../../algorithm/fsrs";
import { FSRS7_DEFAULT_WEIGHTS, fsrs7Recall } from "../../algorithm/fsrs7";
import { fsrs7FromS90, fsrs7MemoryFromHistory } from "../../algorithm/fsrs7-memory";
import type { FSRSProfile } from "../../algorithm/fsrs-weights";
import type { IDatabaseService } from "../../database/DatabaseService.interface";
import { CREATE_TABLES_SQL } from "../../database/schemas";
import { DEFAULT_DECK_PROFILE } from "../../database/types";
import { DEFAULT_SETTINGS } from "../../settings";
import { allMemoryReviews } from "../memory-history";
import { predictionModelOf, StatisticsService } from "../StatisticsService";

const DAY = 86_400_000;
const NOW = new Date("2026-12-12T12:00:00.000Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

// Weights unlike the shipped ones: an FSRS-6 set for a deck trained before FSRS-7.
const FSRS6_WEIGHTS = [
  0.3, 1.1, 2.5, 9, 6, 0.9, 2.8, 0.01, 1.0, 0.2, 0.9, 1.4, 0.07, 0.3, 1.5, 0.5, 1.9, 0.6, 0.1, 0.07, 0.2,
];
const FSRS7_WEIGHTS = FSRS7_DEFAULT_WEIGHTS.map((w, i) => (i < 4 ? w * 1.5 : w));

const LOG_COLUMNS =
  "id, flashcard_id, last_reviewed_at, reviewed_at, rating, rating_label, time_elapsed_ms, old_state, old_stability, new_state, new_stability, old_interval_minutes, new_interval_minutes, old_due_at, new_due_at, elapsed_days, retrievability, request_retention, maximum_interval_days, min_minutes, fsrs_weights_version, scheduler_version";
const LABELS = ["again", "hard", "good", "easy"];

let db: Database;
let logId = 0;

interface Sets {
  fsrs6?: number[];
  fsrs7?: number[];
}

async function querySql<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
  const result = db.exec(sql, params)[0];
  if (!result) return [];
  return result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) as T[];
}

function serviceWith(profiles: Record<string, FSRSProfile>, sets: Sets = {}): StatisticsService {
  const service = {
    querySql,
    getAllDecksWithProfiles: async () =>
      Object.entries(profiles).map(([id, profile]) => ({
        id,
        profile: { ...DEFAULT_DECK_PROFILE, fsrs: { requestRetention: 0.9, profile } },
      })),
    getActiveTrainedWeightSet: async (version?: string) => {
      const weights = version === "fsrs-7" ? sets.fsrs7 : sets.fsrs6;
      return weights ? { id: version ?? "fsrs-6", weights, weightsVersion: version ?? "fsrs-6" } : null;
    },
  };
  return new StatisticsService(service as unknown as IDatabaseService, DEFAULT_SETTINGS);
}

function addDeck(id: string): void {
  db.run(
    "INSERT INTO decks (id, name, filepath, tag, profile_id, created, modified) VALUES (?, ?, ?, '#decks', 'profile_default', ?, ?)",
    [id, id, `${id}.md`, ago(400), ago(400)]
  );
}

interface CardSetup {
  deck: string;
  state?: "new" | "review";
  stability?: number;
  difficulty?: number;
  lastReviewed?: string | null;
  suspended?: boolean;
}

function addCard(id: string, setup: CardSetup): void {
  db.run(
    `INSERT INTO flashcards (id, deck_id, front, back, type, source_file, content_hash, state, due_date, interval, repetitions,
      difficulty, stability, lapses, last_reviewed, suspended_at, created, modified)
     VALUES (?, ?, ?, 'b', 'header-paragraph', 'x', 'h', ?, ?, 0, 0, ?, ?, 0, ?, ?, ?, ?)`,
    [
      id,
      setup.deck,
      `front ${id}`,
      setup.state ?? "review",
      ago(-5),
      setup.difficulty ?? 5,
      setup.stability ?? 0,
      setup.lastReviewed === undefined ? null : setup.lastReviewed,
      setup.suspended ? ago(1) : null,
      ago(400),
      ago(400),
    ]
  );
}

interface LogSetup {
  card: string;
  at: string;
  rating: number;
  oldState?: "new" | "review";
  elapsedDays?: number;
  chance?: number;
  version?: string;
  id?: string;
  last?: string;
  oldStability?: number;
}

function addLog(log: LogSetup): void {
  const values: SqlValue[] = [
    log.id ?? `log_${logId++}`, log.card, log.last ?? log.at, log.at, log.rating, LABELS[log.rating - 1], 5000,
    log.oldState ?? "review", log.oldStability ?? 10, "review", 10, 1440, 1440, log.at, log.at,
    log.elapsedDays ?? 3, log.chance ?? 0.9, 0.9, 36500, 1, log.version ?? "TRAINED-v7", "1.0",
  ];
  db.run(`INSERT INTO review_logs (${LOG_COLUMNS}) VALUES (${values.map(() => "?").join(", ")})`, values);
}

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(CREATE_TABLES_SQL);
  logId = 0;
  for (const deck of ["deck_a", "deck_b"]) addDeck(deck);
});

afterEach(() => db.close());

describe("recall today", () => {
  it("reads a deck trained only with FSRS-6 on its trained curve, from the time since each card's last review", async () => {
    addCard("c1", { deck: "deck_a", stability: 10, lastReviewed: ago(2) });
    addCard("c2", { deck: "deck_a", stability: 3, lastReviewed: ago(9.5) });
    addCard("c3", { deck: "deck_a", stability: 50, lastReviewed: ago(0.2) });
    const recall = await serviceWith({ deck_a: "TRAINED" }, { fsrs6: FSRS6_WEIGHTS }).getRecallToday(["deck_a"], NOW);

    const fsrs = new FSRS({ requestRetention: 0.9, profile: "TRAINED", weights: FSRS6_WEIGHTS });
    const chances = [fsrs.forgettingCurve(2, 10), fsrs.forgettingCurve(9.5, 3), fsrs.forgettingCurve(0.2, 50)];
    expect(recall.cards).toBe(3);
    expect(recall.expected).toBeCloseTo(chances.reduce((a, b) => a + b, 0), 10);
    expect(recall.bands.reduce((a, b) => a + b, 0)).toBe(3);
    // Only c2, well past its stability, drops below 85%.
    expect(recall.bands[4] + recall.bands[3]).toBe(2);
  });

  it("replays an FSRS-7 deck's cards from their history with the active set", async () => {
    addCard("c1", { deck: "deck_a", stability: 12, difficulty: 4, lastReviewed: ago(4) });
    addLog({ card: "c1", at: ago(20), rating: 3, oldState: "new", elapsedDays: 0 });
    addLog({ card: "c1", at: ago(14), rating: 3, last: ago(20), elapsedDays: 6 });
    addLog({ card: "c1", at: ago(4), rating: 2, last: ago(14), elapsedDays: 10 });
    const recall = await serviceWith({ deck_a: "TRAINED" }, { fsrs6: FSRS6_WEIGHTS, fsrs7: FSRS7_WEIGHTS }).getRecallToday(
      ["deck_a"],
      NOW
    );

    const memory = fsrs7MemoryFromHistory((await allMemoryReviews({ querySql })).get("c1") ?? [], FSRS7_WEIGHTS);
    if (!memory) throw new Error("no memory replayed");
    expect(memory.lastReviewedAt).toBe(Date.parse(ago(4)));
    expect(recall.cards).toBe(1);
    expect(recall.expected).toBeCloseTo(fsrs7Recall(memory.state, 4, FSRS7_WEIGHTS), 10);
  });

  it("gives a standard deck FSRS-7's default weights, seeding a card without history from its stored stability", async () => {
    addCard("c1", { deck: "deck_a", stability: 30, difficulty: 6, lastReviewed: ago(15) });
    const recall = await serviceWith({ deck_a: "STANDARD" }, { fsrs6: FSRS6_WEIGHTS }).getRecallToday([], NOW);

    const state = fsrs7FromS90(30, 6, FSRS7_DEFAULT_WEIGHTS);
    expect(recall.expected).toBeCloseTo(fsrs7Recall(state, 15, FSRS7_DEFAULT_WEIGHTS), 10);
  });

  it("adds decks on different models together, each on its own", async () => {
    addCard("a1", { deck: "deck_a", stability: 10, lastReviewed: ago(2) });
    addCard("b1", { deck: "deck_b", stability: 10, lastReviewed: ago(2) });
    const service = serviceWith({ deck_a: "TRAINED", deck_b: "STANDARD" }, { fsrs6: FSRS6_WEIGHTS });
    const both = await service.getRecallToday([], NOW);
    const a = await service.getRecallToday(["deck_a"], NOW);
    const b = await service.getRecallToday(["deck_b"], NOW);

    const fsrs6 = new FSRS({ requestRetention: 0.9, profile: "TRAINED", weights: FSRS6_WEIGHTS });
    expect(a.expected).toBeCloseTo(fsrs6.forgettingCurve(2, 10), 10);
    expect(b.expected).toBeCloseTo(fsrs7Recall(fsrs7FromS90(10, 5, FSRS7_DEFAULT_WEIGHTS), 2, FSRS7_DEFAULT_WEIGHTS), 10);
    expect(a.expected).not.toBeCloseTo(b.expected, 4);
    expect(both.cards).toBe(2);
    expect(both.expected).toBeCloseTo(a.expected + b.expected, 10);
  });

  it("bands cards from under 50% to 95% and up, lowest first", async () => {
    addCard("fresh", { deck: "deck_a", stability: 100, lastReviewed: ago(0.01) });
    addCard("old", { deck: "deck_a", stability: 1, lastReviewed: ago(200) });
    const recall = await serviceWith({ deck_a: "TRAINED" }, { fsrs6: FSRS6_WEIGHTS }).getRecallToday(["deck_a"], NOW);
    expect(recall.bands).toEqual([1, 0, 0, 0, 1]);
  });

  it("leaves out new and suspended cards and those without a memory, and is empty without studied cards", async () => {
    addCard("new", { deck: "deck_a", state: "new" });
    addCard("held", { deck: "deck_a", stability: 10, lastReviewed: ago(1), suspended: true });
    addCard("blank", { deck: "deck_a", stability: 0, lastReviewed: null });
    const recall = await serviceWith({ deck_a: "STANDARD" }).getRecallToday(["deck_a"], NOW);
    expect(recall).toEqual({ cards: 0, expected: 0, bands: [0, 0, 0, 0, 0] });
  });
});

describe("prediction check", () => {
  const PERIOD = { start: new Date(NOW.getTime() - 30 * DAY), end: NOW };

  beforeEach(() => {
    addCard("c1", { deck: "deck_a", stability: 10, lastReviewed: ago(1) });
    addCard("c2", { deck: "deck_b", stability: 10, lastReviewed: ago(1) });
  });

  it("bands reviews a day or more apart by their logged chance, with the share remembered", async () => {
    const logs: [number, number][] = [
      [0.6, 1], [0.65, 3],
      [0.75, 3],
      [0.85, 3], [0.82, 1], [0.88, 3],
      [0.92, 3], [0.93, 4],
      [0.97, 3], [0.95, 2],
    ];
    logs.forEach(([chance, rating], i) => addLog({ card: "c1", at: ago(10 - i * 0.5), rating, chance }));
    const check = await serviceWith({}).getPredictionCheck(["deck_a"], PERIOD);

    expect(check.bands).toEqual([
      { reviews: 2, remembered: 1 },
      { reviews: 1, remembered: 1 },
      { reviews: 3, remembered: 2 },
      { reviews: 2, remembered: 2 },
      { reviews: 2, remembered: 2 },
    ]);
    expect(check.reviews).toBe(10);
    expect(check.expected).toBeCloseTo(logs.reduce((sum, [chance]) => sum + chance, 0) / 10, 10);
    expect(check.actual).toBeCloseTo(0.8, 10);
    const loss = -logs.reduce((sum, [p, rating]) => sum + (rating > 1 ? Math.log(p) : Math.log(1 - p)), 0) / logs.length;
    expect(check.logLoss).toBeCloseTo(loss, 10);
  });

  it("leaves out same-day returns, first reviews, imported history and reviews outside the period or scope", async () => {
    addLog({ card: "c1", at: ago(5), rating: 3, chance: 0.9 });
    addLog({ card: "c1", at: ago(4), rating: 1, chance: 0.5, elapsedDays: 0.2 });
    addLog({ card: "c1", at: ago(4), rating: 1, chance: 1, oldState: "new", elapsedDays: 0 });
    addLog({ card: "c1", at: ago(3), rating: 1, chance: 0.9, id: "log_anki_c1_1" });
    addLog({ card: "c1", at: ago(3), rating: 1, chance: 0.9, id: "log_migrate_c1" });
    addLog({ card: "c1", at: ago(60), rating: 1, chance: 0.9 });
    addLog({ card: "c2", at: ago(2), rating: 1, chance: 0.9 });
    const service = serviceWith({});

    const scoped = await service.getPredictionCheck(["deck_a"], PERIOD);
    expect(scoped.reviews).toBe(1);
    expect(scoped.actual).toBe(1);
    expect((await service.getPredictionCheck([], PERIOD)).reviews).toBe(2);
    expect((await service.getPredictionCheck(["deck_a"], { start: null, end: NOW })).reviews).toBe(2);
  });

  it("names the model only when every review shares one", async () => {
    addLog({ card: "c1", at: ago(5), rating: 3, version: "TRAINED-v7" });
    addLog({ card: "c1", at: ago(4), rating: 3, version: "TRAINED-v7" });
    const service = serviceWith({});
    expect((await service.getPredictionCheck(["deck_a"], PERIOD)).model).toEqual({ fsrs: 7, trained: true });

    addLog({ card: "c1", at: ago(3), rating: 3, version: "STANDARD-v7" });
    expect((await service.getPredictionCheck(["deck_a"], PERIOD)).model).toBeNull();
    expect((await service.getPredictionCheck(["deck_a"], { start: new Date(NOW.getTime() - 3.5 * DAY), end: NOW })).model).toEqual({
      fsrs: 7,
      trained: false,
    });
  });

  it("leaves out logs from builds before FSRS-7", async () => {
    addLog({ card: "c1", at: ago(5), rating: 3, version: "TRAINED-v7" });
    addLog({ card: "c1", at: ago(4), rating: 1, version: "STANDARD-v6" });
    addLog({ card: "c1", at: ago(3), rating: 3, version: "1.0" });
    const check = await serviceWith({}).getPredictionCheck(["deck_a"], PERIOD);
    expect(check.reviews).toBe(1);
    expect(check.model).toEqual({ fsrs: 7, trained: true });
  });

  it("reads models from weights versions, and nothing from an unknown one", () => {
    expect(predictionModelOf("STANDARD-v7")).toEqual({ fsrs: 7, trained: false });
    expect(predictionModelOf("TRAINED-v6")).toEqual({ fsrs: 6, trained: true });
    expect(predictionModelOf("INTENSIVE-v6")).toEqual({ fsrs: 6, trained: false });
    expect(predictionModelOf("1.0")).toBeNull();
  });

  it("is empty without reviews", async () => {
    const check = await serviceWith({}).getPredictionCheck(["deck_a"], PERIOD);
    expect(check).toEqual({
      reviews: 0,
      expected: 0,
      actual: 0,
      bands: [0, 1, 2, 3, 4].map(() => ({ reviews: 0, remembered: 0 })),
      logLoss: null,
      model: null,
    });
  });
});
