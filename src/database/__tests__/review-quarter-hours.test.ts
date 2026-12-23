import initSqlJs, { type Database, type SqlValue } from "sql.js";
import type { IDatabaseService } from "../DatabaseService.interface";
import { CREATE_TABLES_SQL } from "../schemas";
import {
  QUARTER_HOUR_MS,
  REVIEW_QUARTER_HOURS_BUILD_TRIGGER_SQL,
  REVIEW_QUARTER_HOURS_FROM_LOGS_SQL,
  REVIEW_QUARTER_HOURS_READ_COLUMNS,
  REVIEW_QUARTER_HOURS_STATE_SQL,
  REVIEW_QUARTER_HOURS_TRIGGERS,
  REVIEW_QUARTER_HOURS_TRIGGER_SQL,
  REVIEW_QUARTER_HOURS_VERSION,
  buildReviewQuarterHoursWith,
  ensureReviewQuarterHours,
  quarterHourKey,
  quarterHourKeySQL,
  reviewQuarterHoursState,
} from "../review-quarter-hours";
import { buildKeptReviewSumsWith, ensureKeptReviewSums, keptReviewSumsSettled } from "../kept-review-sums";
import { REVIEW_TOTALS_STATE_SQL, REVIEW_TOTALS_TRIGGERS, reviewTotalsState } from "../review-totals";
import type { SchemaEntry } from "../kept-sums";
import { DEFAULT_SETTINGS } from "../../settings";
import { StatisticsService } from "../../services/StatisticsService";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-27T12:00:00.000Z");
const COLUMNS =
  "id, flashcard_id, last_reviewed_at, reviewed_at, rating, rating_label, time_elapsed_ms, old_state, old_repetitions, old_stability, new_state, new_stability, old_interval_minutes, new_interval_minutes, old_due_at, new_due_at, elapsed_days, retrievability, request_retention, maximum_interval_days, min_minutes, fsrs_weights_version, scheduler_version";
const LABELS = ["again", "hard", "good", "easy"];
const DECKS = ["deck_a", "deck_b", "deck_c"];
// Stabilities either side of each level's bounds, and new.
const STABILITIES = [0, 0.5, 1, 3, 20.9, 21, 50, 89.9, 90, 179.9, 180, 900];

let db: Database;
let seed = 1;
let next = 0;

const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(CREATE_TABLES_SQL);
  seed = 1;
  next = 0;
  for (const deck of DECKS) {
    db.run(
      "INSERT INTO decks (id, name, filepath, tag, profile_id, created, modified) VALUES (?, ?, ?, '#decks', 'profile_default', ?, ?)",
      [deck, deck, `${deck}.md`, NOW.toISOString(), NOW.toISOString()]
    );
  }
  // Cards 0–9 in deck_a, 10–13 in deck_b, 14 in deck_c.
  for (let card = 0; card < 15; card++) {
    const deck = card < 10 ? "deck_a" : card < 14 ? "deck_b" : "deck_c";
    const stability = STABILITIES[card % STABILITIES.length];
    db.run(
      `INSERT INTO flashcards (id, deck_id, front, back, type, source_file, content_hash, state, due_date, interval, repetitions, difficulty, stability, lapses, created, modified)
       VALUES (?, ?, ?, 'b', 'header-paragraph', 'x', 'h', ?, ?, 0, 0, 5, ?, 0, ?, ?)`,
      [`card_${card}`, deck, `front ${card}`, stability === 0 ? "new" : "review", NOW.toISOString(), stability, NOW.toISOString(), NOW.toISOString()]
    );
  }
});

afterEach(() => db.close());

interface LogOptions {
  /** The cards to review; card_15 has no flashcard row, its history outlives the card. */
  cards?: number;
  at?: () => string;
  verb?: string;
}

/** Reviews of random cards at random times over the last two years, unless `at` says when. */
function addLogs(count: number, { cards = 15, at, verb = "INSERT" }: LogOptions = {}): void {
  for (let i = 0; i < count; i++) {
    const rating = 1 + Math.floor(random() * 4);
    const when = at ? at() : new Date(NOW.getTime() - random() * 730 * DAY).toISOString();
    const fresh = random() < 0.15;
    const values: SqlValue[] = [
      `log_${next++}`, `card_${Math.floor(random() * cards)}`, when, when, rating, LABELS[rating - 1],
      random() < 0.1 ? null : Math.floor(random() * 20_000) - 500,
      fresh ? "new" : "review", fresh ? 0 : Math.floor(random() * 6), fresh ? 0 : pick(STABILITIES),
      "review", pick(STABILITIES), 600, 5_000, when, when, 1, 0.9, 0.9, 36500, 1, "v", "v",
    ];
    db.run(`${verb} INTO review_logs (${COLUMNS}) VALUES (${values.map(() => "?").join(", ")})`, values);
  }
}

function rows(sql: string, params: SqlValue[] = []): SqlValue[][] {
  return db.exec(sql, params)[0]?.values ?? [];
}

const kept = () => rows("SELECT * FROM review_quarter_hours ORDER BY quarter_hour");
const fromLogs = () => rows(`${REVIEW_QUARTER_HOURS_FROM_LOGS_SQL} ORDER BY quarter_hour`);
const schema = (): SchemaEntry[] =>
  rows(REVIEW_QUARTER_HOURS_STATE_SQL).map(([type, name]) => ({ type: String(type), name: String(name) }));
const triggers = () =>
  rows("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'review_quarter_hours%' ORDER BY name").map(([name]) => name);

// One change per column the quarter hours read, each moving a review across a line the rules draw.
const CHANGES: Record<string, string> = {
  reviewed_at: "reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', reviewed_at, '+7 minutes')",
  rating: "rating = CASE WHEN rating = 1 THEN 4 ELSE 1 END",
  rating_label: "rating_label = CASE WHEN rating_label = 'again' THEN 'easy' ELSE 'again' END",
  time_elapsed_ms: "time_elapsed_ms = CASE WHEN time_elapsed_ms > 0 THEN -time_elapsed_ms ELSE 3000 END",
  old_repetitions: "old_repetitions = CASE WHEN old_repetitions = 0 THEN 2 WHEN old_repetitions < 3 THEN 3 ELSE 0 END",
  old_state: "old_state = CASE WHEN old_state = 'new' THEN 'review' ELSE 'new' END",
  old_stability: "old_stability = CASE WHEN old_stability < 21 THEN 95 ELSE 0.5 END",
  new_state: "new_state = CASE WHEN new_state = 'new' THEN 'review' ELSE 'new' END",
  new_stability: "new_stability = CASE WHEN new_stability < 90 THEN 400 ELSE 2 END",
};

describe("kept review quarter hours", () => {
  it("are built from the history a database already has", () => {
    addLogs(400);
    expect(reviewQuarterHoursState(schema())).toBe("rebuild");
    expect(ensureReviewQuarterHours(db)).toBe("current");
    expect(kept()).toEqual(fromLogs());
    expect(kept().length).toBeGreaterThan(300);
  });

  it("follow inserts, ignored duplicates and deletes", () => {
    addLogs(200);
    ensureReviewQuarterHours(db);
    addLogs(200);
    expect(kept()).toEqual(fromLogs());
    next = 100;
    addLogs(100, { verb: "INSERT OR IGNORE" });
    expect(kept()).toEqual(fromLogs());
    db.run("DELETE FROM review_logs WHERE rowid % 3 = 0");
    expect(kept()).toEqual(fromLogs());
    db.run("DELETE FROM review_logs");
    expect(kept()).toEqual([]);
  });

  it("are watched for every column they read", () => {
    expect([...REVIEW_QUARTER_HOURS_READ_COLUMNS].sort()).toEqual(Object.keys(CHANGES).sort());
  });

  it.each(Object.entries(CHANGES))("follow a change of %s", (_column, change) => {
    addLogs(300);
    ensureReviewQuarterHours(db);
    db.run(`UPDATE review_logs SET ${change} WHERE rowid % 2 = 0`);
    expect(kept()).toEqual(fromLogs());
  });

  it("key each toISOString timestamp by its quarter hour, and others by ''", () => {
    const stamps: string[] = [];
    for (let i = 0; i < 2000; i++) stamps.push(new Date(Date.UTC(1990, 0, 1) + Math.floor(random() * 60 * 365 * DAY)).toISOString());
    for (const base of [Date.UTC(2026, 2, 29, 0, 45), Date.UTC(2026, 9, 25, 23, 59, 59, 999)]) {
      for (const delta of [-1, 0, 1, QUARTER_HOUR_MS - 1, QUARTER_HOUR_MS]) stamps.push(new Date(base + delta).toISOString());
    }
    for (const stamp of stamps) {
      const [[key]] = rows(`SELECT ${quarterHourKeySQL("t")} FROM (SELECT ? AS reviewed_at) t`, [stamp]);
      expect(key).toBe(quarterHourKey(Math.floor(Date.parse(stamp) / QUARTER_HOUR_MS) * QUARTER_HOUR_MS));
    }
    for (const odd of ["2026-11-20 10:00:00", "2026-11-21T23:30:00-05:00", "2026-11-21T23:30:00Z", "2026-11-21T23:30:00.0000Z", "2026-11-21"]) {
      const [[key]] = rows(`SELECT ${quarterHourKeySQL("t")} FROM (SELECT ? AS reviewed_at) t`, [odd]);
      expect(key).toBe("");
    }
  });

  it("are rebuilt after the review log table is", () => {
    addLogs(80);
    ensureReviewQuarterHours(db);
    db.run("CREATE TABLE review_logs_new AS SELECT * FROM review_logs; DROP TABLE review_logs; ALTER TABLE review_logs_new RENAME TO review_logs;");
    addLogs(40);
    expect(reviewQuarterHoursState(schema())).toBe("rebuild");
    expect(ensureReviewQuarterHours(db)).toBe("current");
    expect(kept()).toEqual(fromLogs());
  });

  it("leave a later version's alone, and the review totals' triggers", () => {
    addLogs(30);
    ensureKeptReviewSums(db);
    const later = `review_quarter_hours_insert_v${REVIEW_QUARTER_HOURS_VERSION + 1}`;
    for (const name of REVIEW_QUARTER_HOURS_TRIGGERS) db.run(`DROP TRIGGER ${name}`);
    db.run(`CREATE TRIGGER ${later} AFTER INSERT ON review_logs BEGIN SELECT 1; END`);
    expect(ensureReviewQuarterHours(db)).toBe("newer");
    expect(triggers()).toEqual([later]);
    const totals = rows(REVIEW_TOTALS_STATE_SQL).map(([type, name]) => ({ type: String(type), name: String(name) }));
    expect(reviewTotalsState(totals)).toBe("current");
  });

  it("are built in slices, counting what is written between them", async () => {
    addLogs(300);
    let left = 3;
    const build = () => buildReviewQuarterHoursWith(asyncQuery, asyncExecute, { sliceRows: 40, wanted: () => left-- > 0 });
    expect(await build()).toBe("building");
    addLogs(50);
    db.run("DELETE FROM review_logs WHERE rowid IN (5, 6, 200, 201)");
    for (const change of Object.values(CHANGES)) db.run(`UPDATE review_logs SET ${change} WHERE rowid % 7 = 0`);
    left = 100;
    expect(await build()).toBe("current");
    expect(kept()).toEqual(fromLogs());
    addLogs(20);
    expect(kept()).toEqual(fromLogs());
  });
});

describe("every kept review sum", () => {
  it("is built together, and stops at the first left unfinished", async () => {
    addLogs(200);
    expect(await keptReviewSumsSettled(asyncQuery)).toBe(false);
    let left = 2;
    expect(await buildKeptReviewSumsWith(asyncQuery, asyncExecute, { sliceRows: 50, wanted: () => left-- > 0 })).toBe("building");
    expect(reviewQuarterHoursState(schema())).toBe("rebuild");
    expect(await buildKeptReviewSumsWith(asyncQuery, asyncExecute, { sliceRows: 50 })).toBe("current");
    expect(await keptReviewSumsSettled(asyncQuery)).toBe(true);
    expect(kept()).toEqual(fromLogs());
  });

  it("is built in one go for a synchronous database", () => {
    addLogs(100);
    ensureKeptReviewSums(db);
    const names = rows("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").map(([name]) => String(name));
    expect(names).toEqual([...REVIEW_QUARTER_HOURS_TRIGGERS, ...REVIEW_TOTALS_TRIGGERS].sort());
  });
});

const asyncQuery = async (sql: string) => {
  const result = db.exec(sql)[0];
  return result ? result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) : [];
};
const asyncExecute = async (sql: string) => {
  db.run(sql);
};

/** A statistics service over `db` that only queries it. */
function statistics(): StatisticsService {
  const service: Pick<IDatabaseService, "querySql"> = {
    querySql: async <T>(sql: string, params: SqlValue[] = []) => {
      const result = db.exec(sql, params)[0];
      if (!result) return [];
      return result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) as T[];
    },
  };
  return new StatisticsService(service as IDatabaseService, DEFAULT_SETTINGS);
}

/** What `read` gives from the logs and from the kept quarter hours, and whether the second read them. */
async function bothWays<T>(read: (stats: StatisticsService) => Promise<T>): Promise<{ logs: T; kept: T; readKept: boolean }> {
  const logs = await read(statistics());
  ensureKeptReviewSums(db);
  const spy = jest.spyOn(db, "exec");
  const fromKept = await read(statistics());
  const readKept = spy.mock.calls.some(([sql]) => /FROM review_quarter_hours q/.test(String(sql)));
  spy.mockRestore();
  return { logs, kept: fromKept, readKept };
}

const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
/** Each window's first and last millisecond, and either side, as the screen and the chart cut them. */
function edgeTimes(): string[] {
  const cuts: number[] = [NOW.getTime()];
  for (const days of [7, 30, 90, 365, 400]) {
    const local = new Date(NOW);
    local.setDate(local.getDate() - days);
    cuts.push(local.getTime(), NOW.getTime() - days * DAY);
  }
  const times: string[] = [];
  for (const cut of cuts) for (const delta of [-1, 0, 1]) times.push(new Date(cut + delta).toISOString());
  return times;
}

describe("statistics from the kept quarter hours", () => {
  beforeEach(() => {
    addLogs(1500);
    const edges = edgeTimes();
    let k = 0;
    addLogs(edges.length * 2, { at: () => edges[k++ % edges.length] });
    // Later than any window reaches.
    addLogs(5, { at: () => new Date(NOW.getTime() + 3 * DAY).toISOString() });
  });

  const scopes: [string, string[]][] = [
    ["every review", []],
    ["every deck", DECKS],
    ["two decks", ["deck_a", "deck_b"]],
    ["one small deck", ["deck_c"]],
  ];

  it.each(scopes)("give the screen what the logs give, all time, for %s", async (_name, deckIds) => {
    const first = new Date(String(rows("SELECT MIN(reviewed_at) FROM review_logs")[0][0]));
    first.setHours(0, 0, 0, 0);
    const reach = Math.ceil((NOW.getTime() - first.getTime()) / DAY) + 1;
    const { logs, kept: fromKept, readKept } = await bothWays((stats) =>
      stats.getStatisticsScreen(deckIds, { start: first, end: NOW }, reach, reach, NOW)
    );
    expect(fromKept).toEqual(logs);
    expect(readKept).toBe(deckIds.join() !== "deck_c");
    expect(logs.activity.size).toBeGreaterThan(deckIds.join() === "deck_c" ? 50 : 400);
  });

  it.each([
    ["30days", 30, 365],
    ["3months", 90, 200],
    ["12months", 365, 365],
  ] as [string, number, number][])("give the screen what the logs give, %s", async (timeframe, days, activityDays) => {
    for (const [, deckIds] of scopes) {
      const { logs, kept: fromKept } = await bothWays((stats) => stats.getStatisticsScreen(deckIds, timeframe, days, activityDays, NOW));
      expect(fromKept).toEqual(logs);
      for (const name of [...REVIEW_QUARTER_HOURS_TRIGGERS, ...REVIEW_TOTALS_TRIGGERS]) db.run(`DROP TRIGGER ${name}`);
    }
  });

  it("give the screen what the logs give for dates in the past", async () => {
    const range = { start: daysAgo(200), end: new Date(daysAgo(100).getTime() + 1234) };
    const { logs, kept: fromKept, readKept } = await bothWays((stats) => stats.getStatisticsScreen(["deck_a", "deck_b"], range, 101, 365, NOW));
    expect(fromKept).toEqual(logs);
    expect(readKept).toBe(true);
  });

  it.each(scopes)("walk knowledge back as the logs do, for %s", async (_name, deckIds) => {
    for (const range of [
      { start: null, end: NOW },
      { start: daysAgo(30), end: NOW },
      { start: daysAgo(400), end: daysAgo(35) },
      { start: new Date(daysAgo(3).getTime() + 17), end: new Date(daysAgo(2).getTime() + 5) },
    ]) {
      const { logs, kept: fromKept, readKept } = await bothWays((stats) => stats.getKnowledgeOverTime(deckIds, range, NOW));
      expect(fromKept).toEqual(logs);
      expect(readKept).toBe(deckIds.join() !== "deck_c");
      for (const name of [...REVIEW_QUARTER_HOURS_TRIGGERS, ...REVIEW_TOTALS_TRIGGERS]) db.run(`DROP TRIGGER ${name}`);
    }
  });

  it("walk back the reviews after a range that ended in the past", async () => {
    const stats = statistics();
    const range = { start: daysAgo(400), end: daysAgo(35) };
    const past = await stats.getKnowledgeOverTime(DECKS, range, NOW);
    const now = await stats.getKnowledgeOverTime(DECKS, { start: daysAgo(35), end: NOW }, NOW);
    expect(past[past.length - 1].levels).toEqual(now[0].levels);
    expect(past[past.length - 1].levels).not.toEqual(now[now.length - 1].levels);
  });

  it("read the logs while a timestamp isn't in toISOString's shape", async () => {
    addLogs(1, { at: () => "2026-11-20 10:00:00" });
    const { logs, kept: fromKept, readKept } = await bothWays((stats) => stats.getKnowledgeOverTime([], { start: null, end: NOW }, NOW));
    expect(fromKept).toEqual(logs);
    expect(readKept).toBe(false);
  });

  it("read the logs while the review totals aren't kept, unless every review counts", async () => {
    const first = new Date(String(rows("SELECT MIN(reviewed_at) FROM review_logs")[0][0]));
    const read = (deckIds: string[]) => (stats: StatisticsService) => stats.getStatisticsScreen(deckIds, { start: first, end: NOW }, 30, 365, NOW);
    ensureKeptReviewSums(db);
    for (const name of REVIEW_TOTALS_TRIGGERS) db.run(`DROP TRIGGER ${name}`);
    const spy = jest.spyOn(db, "exec");
    await read(DECKS)(statistics());
    expect(spy.mock.calls.some(([sql]) => /FROM review_quarter_hours q/.test(String(sql)))).toBe(false);
    await read([])(statistics());
    expect(spy.mock.calls.some(([sql]) => /FROM review_quarter_hours q/.test(String(sql)))).toBe(true);
    spy.mockRestore();
  });
});

/** FNV-1a over the rules: any change to them, layout included, needs REVIEW_QUARTER_HOURS_VERSION bumped and this pin renewed. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16);
}

it("change only with a new version", () => {
  const rules = [...REVIEW_QUARTER_HOURS_TRIGGER_SQL, ...REVIEW_QUARTER_HOURS_BUILD_TRIGGER_SQL, REVIEW_QUARTER_HOURS_FROM_LOGS_SQL].join("\n");
  expect({ version: REVIEW_QUARTER_HOURS_VERSION, rules: fingerprint(rules) }).toEqual({ version: 2, rules: "e5976a96" });
});
