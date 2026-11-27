import initSqlJs, { type Database, type SqlValue } from "sql.js";
import type { IDatabaseService } from "../DatabaseService.interface";
import { CREATE_TABLES_SQL } from "../schemas";
import {
  REVIEW_TOTALS_FROM_LOGS_SQL,
  REVIEW_TOTALS_READ_COLUMNS,
  REVIEW_TOTALS_STATE_SQL,
  REVIEW_TOTALS_TRIGGER_SQL,
  REVIEW_TOTALS_VERSION,
  ensureReviewTotals,
  buildReviewTotalsWith,
  reviewTotalsStartSQL,
  REVIEW_TOTALS_BUILD_TRIGGER_SQL,
  REVIEW_TOTALS_MORE_SQL,
  reviewTotalsState,
  type SchemaEntry,
} from "../review-totals";
import { DEFAULT_SETTINGS } from "../../settings";
import { StatisticsService } from "../../services/StatisticsService";

const NOW = "2026-11-27T00:00:00.000Z";
const COLUMNS =
  "id, flashcard_id, last_reviewed_at, reviewed_at, rating, rating_label, time_elapsed_ms, old_state, old_stability, new_state, new_stability, old_interval_minutes, new_interval_minutes, old_due_at, new_due_at, elapsed_days, retrievability, request_retention, maximum_interval_days, min_minutes, fsrs_weights_version, scheduler_version";
const LABELS = ["again", "hard", "good", "easy"];

let db: Database;
let seed = 1;
let next = 0;

const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(CREATE_TABLES_SQL);
  seed = 1;
  next = 0;
  for (const deck of ["deck_a", "deck_b", "deck_c"]) {
    db.run(
      "INSERT INTO decks (id, name, filepath, tag, profile_id, created, modified) VALUES (?, ?, ?, '#decks', 'profile_default', ?, ?)",
      [deck, deck, `${deck}.md`, NOW, NOW]
    );
  }
  for (let card = 0; card < 12; card++) {
    db.run(
      `INSERT INTO flashcards (id, deck_id, front, back, type, source_file, content_hash, state, due_date, interval, repetitions, difficulty, stability, lapses, created, modified)
       VALUES (?, ?, ?, 'b', 'header-paragraph', 'x', 'h', 'review', ?, 0, 0, 5, 0, 0, ?, ?)`,
      [`card_${card}`, ["deck_a", "deck_b", "deck_c"][card % 3], `front ${card}`, NOW, NOW, NOW]
    );
  }
});

afterEach(() => db.close());

/** A review of a random card, half of them a day or more after the last, a few of them new. */
function addLogs(count: number, verb = "INSERT"): void {
  for (let i = 0; i < count; i++) {
    const rating = 1 + Math.floor(random() * 4);
    const at = new Date(Date.UTC(2026, 0, 1) + next * 60_000).toISOString();
    // Card 12 has no flashcard row: its history outlives the card.
    const card = `card_${Math.floor(random() * 13)}`;
    const values: SqlValue[] = [
      `log_${next++}`, card, at, at, rating, LABELS[rating - 1], Math.floor(random() * 20_000),
      random() < 0.2 ? "new" : "review", random() * 50, "review", random() * 50,
      random() < 0.5 ? 600 : 5_000, random() < 0.5 ? 600 : 5_000, at, at, 1, 0.9, 0.9, 36500, 1, "v", "v",
    ];
    db.run(`${verb} INTO review_logs (${COLUMNS}) VALUES (${values.map(() => "?").join(", ")})`, values);
  }
}

function rows(sql: string): SqlValue[][] {
  return db.exec(sql)[0]?.values ?? [];
}

const kept = () => rows("SELECT * FROM review_totals ORDER BY flashcard_id");
const fromLogs = () => rows(`${REVIEW_TOTALS_FROM_LOGS_SQL} ORDER BY rl.flashcard_id`);
const schema = (): SchemaEntry[] =>
  rows(REVIEW_TOTALS_STATE_SQL).map(([type, name]) => ({ type: String(type), name: String(name) }));
const triggers = () => rows("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").map(([name]) => name);

// One change per column a total reads, each moving it across the line the rules draw.
const CHANGES: Record<string, string> = {
  flashcard_id: "flashcard_id = CASE WHEN flashcard_id = 'card_1' THEN 'card_2' ELSE 'card_1' END",
  time_elapsed_ms: "time_elapsed_ms = time_elapsed_ms + 1000",
  rating: "rating = CASE WHEN rating = 1 THEN 4 ELSE 1 END",
  old_interval_minutes: "old_interval_minutes = CASE WHEN old_interval_minutes > 1440 THEN 10 ELSE 5000 END",
  old_state: "old_state = CASE WHEN old_state = 'new' THEN 'review' ELSE 'new' END",
  new_state: "new_state = CASE WHEN new_state = 'new' THEN 'review' ELSE 'new' END",
  new_interval_minutes: "new_interval_minutes = CASE WHEN new_interval_minutes > 1440 THEN 10 ELSE 5000 END",
  old_stability: "old_stability = CASE WHEN old_stability < 21 THEN 40 ELSE 5 END",
};

describe("kept review totals", () => {
  it("are built from the history a database already has", () => {
    addLogs(200);
    expect(reviewTotalsState(schema())).toBe("rebuild");
    expect(ensureReviewTotals(db)).toBe("current");
    expect(kept()).toEqual(fromLogs());
    expect(kept().length).toBe(13);
  });

  it("are not built again once current", () => {
    addLogs(20);
    ensureReviewTotals(db);
    db.run("UPDATE review_totals SET reviews = reviews + 100 WHERE flashcard_id = 'card_1'");
    expect(ensureReviewTotals(db)).toBe("current");
    expect(rows("SELECT reviews FROM review_totals WHERE flashcard_id = 'card_1'")[0][0]).toBeGreaterThan(100);
  });

  it("follow inserts, ignored duplicates, deletes and card id moves", () => {
    addLogs(100);
    ensureReviewTotals(db);
    addLogs(100);
    expect(kept()).toEqual(fromLogs());
    next = 50;
    addLogs(50, "INSERT OR IGNORE");
    expect(kept()).toEqual(fromLogs());
    db.run("DELETE FROM review_logs WHERE rowid % 3 = 0");
    expect(kept()).toEqual(fromLogs());
    db.run("UPDATE review_logs SET flashcard_id = 'card_moved' WHERE flashcard_id = 'card_4'");
    expect(kept()).toEqual(fromLogs());
    expect(rows("SELECT COUNT(*) FROM review_totals WHERE flashcard_id = 'card_4'")[0][0]).toBe(0);
    db.run("DELETE FROM review_logs");
    expect(kept()).toEqual([]);
  });


  it("are watched for every column a total reads", () => {
    expect([...REVIEW_TOTALS_READ_COLUMNS].sort()).toEqual(Object.keys(CHANGES).sort());
  });

  it.each(Object.entries(CHANGES))("follow a change of %s", (_column, change) => {
    addLogs(150);
    ensureReviewTotals(db);
    db.run(`UPDATE review_logs SET ${change} WHERE rowid % 2 = 0`);
    expect(kept()).toEqual(fromLogs());
  });

  it("are rebuilt after the review log table is", () => {
    addLogs(80);
    ensureReviewTotals(db);
    // A migration rebuilds the table, which takes its triggers with it.
    db.run("CREATE TABLE review_logs_new AS SELECT * FROM review_logs; DROP TABLE review_logs; ALTER TABLE review_logs_new RENAME TO review_logs;");
    addLogs(40);
    expect(reviewTotalsState(schema())).toBe("rebuild");
    expect(ensureReviewTotals(db)).toBe("current");
    expect(kept()).toEqual(fromLogs());
  });

  it("are rebuilt when their table is gone", () => {
    addLogs(40);
    ensureReviewTotals(db);
    db.run("DROP TABLE review_totals");
    expect(reviewTotalsState(schema())).toBe("rebuild");
    expect(ensureReviewTotals(db)).toBe("current");
    addLogs(10);
    expect(kept()).toEqual(fromLogs());
  });

  it("replace an older version's triggers", () => {
    addLogs(30);
    db.run("CREATE TABLE review_totals (flashcard_id TEXT PRIMARY KEY, reviews INTEGER)");
    db.run("CREATE TRIGGER review_totals_insert_v0 AFTER INSERT ON review_logs BEGIN UPDATE review_totals SET reviews = reviews + 1; END");
    expect(ensureReviewTotals(db)).toBe("current");
    expect(triggers()).toEqual([...REVIEW_TOTALS_TRIGGER_SQL.map((sql) => sql.split(" ")[2])].sort());
    addLogs(30);
    expect(kept()).toEqual(fromLogs());
  });

  it("leave a later version's alone", () => {
    addLogs(30);
    const later = `review_totals_insert_v${REVIEW_TOTALS_VERSION + 1}`;
    db.run("CREATE TABLE review_totals (flashcard_id TEXT PRIMARY KEY, reviews INTEGER, added INTEGER)");
    db.run(`CREATE TRIGGER ${later} AFTER INSERT ON review_logs BEGIN SELECT 1; END`);
    expect(ensureReviewTotals(db)).toBe("newer");
    expect(triggers()).toEqual([later]);
    expect(rows("SELECT COUNT(*) FROM pragma_table_info('review_totals') WHERE name = 'added'")[0][0]).toBe(1);
  });

  it("leave nothing half built when the build fails", () => {
    addLogs(30);
    db.run("CREATE VIEW review_totals AS SELECT 1 AS reviews");
    expect(() => ensureReviewTotals(db)).toThrow();
    expect(triggers()).toEqual([]);
    // No savepoint is left open, and reviews still go in.
    db.run("BEGIN; COMMIT;");
    addLogs(5);
    expect(rows("SELECT COUNT(*) FROM review_logs")[0][0]).toBe(35);
  });

  it("are built the same way through an asynchronous connection", async () => {
    addLogs(60);
    expect(await buildReviewTotalsWith(asyncQuery, asyncExecute)).toBe("current");
    expect(kept()).toEqual(fromLogs());
    expect(await buildReviewTotalsWith(asyncQuery, asyncExecute)).toBe("current");
  });

  it("drop only review total triggers when rebuilt", () => {
    db.run("CREATE TRIGGER other_trigger AFTER INSERT ON review_logs BEGIN SELECT 1; END");
    expect(reviewTotalsStartSQL(schema())).not.toContain("other_trigger");
  });
});

const asyncQuery = async (sql: string) => {
  const result = db.exec(sql)[0];
  return result ? result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) : [];
};
const asyncExecute = async (sql: string) => {
  db.run(sql);
};

/** Builds in slices of `rows`, stopping once `slices` of them have run; resolves with the state it left. */
async function buildSlices(rows: number, slices: number) {
  let left = slices;
  return buildReviewTotalsWith(asyncQuery, asyncExecute, { sliceRows: rows, wanted: () => left-- > 0 });
}

describe("kept review totals built in slices", () => {
  it("count every log once, whatever is written between slices", async () => {
    addLogs(300);
    expect(await buildSlices(40, 3)).toBe("building");
    expect(reviewTotalsState(schema())).toBe("building");
    const cursor = Number(rows("SELECT cursor FROM review_totals_build")[0][0]);
    expect(cursor).toBe(120);
    addLogs(50);
    // Counted and not yet counted alike: deletes, every counted column changed, card ids moved.
    db.run(`DELETE FROM review_logs WHERE rowid IN (5, 6, 200, 201)`);
    for (const change of Object.values(CHANGES)) db.run(`UPDATE review_logs SET ${change} WHERE rowid % 7 = 0`);
    db.run("UPDATE review_logs SET flashcard_id = 'card_moved' WHERE flashcard_id = 'card_3'");
    expect(await buildSlices(40, 2)).toBe("building");
    // The newest rows go, and new ones take their rowids, below and above where the build stands.
    db.run(`DELETE FROM review_logs WHERE rowid > (SELECT MAX(rowid) - 3 FROM review_logs)`);
    addLogs(10);
    expect(await buildSlices(40, 100)).toBe("current");
    expect(reviewTotalsState(schema())).toBe("current");
    expect(kept()).toEqual(fromLogs());
    addLogs(20);
    db.run("DELETE FROM review_logs WHERE rowid % 5 = 0");
    expect(kept()).toEqual(fromLogs());
  });

  it("are finished by whoever opens the database next", async () => {
    addLogs(200);
    expect(await buildSlices(30, 2)).toBe("building");
    addLogs(30);
    expect(ensureReviewTotals(db)).toBe("current");
    expect(kept()).toEqual(fromLogs());
    expect(triggers()).toEqual([...REVIEW_TOTALS_TRIGGER_SQL.map((sql) => sql.split(" ")[2])].sort());
    expect(rows("SELECT COUNT(*) FROM sqlite_master WHERE name = 'review_totals_build'")[0][0]).toBe(0);
  });

  it("count what is written between the last check and the finish", async () => {
    addLogs(100);
    let written = false;
    const query = async (sql: string) => {
      const result = await asyncQuery(sql);
      if (sql === REVIEW_TOTALS_MORE_SQL && !result[0]?.more && !written) {
        written = true;
        addLogs(25);
      }
      return result;
    };
    expect(await buildReviewTotalsWith(query, asyncExecute, { sliceRows: 30 })).toBe("current");
    expect(written).toBe(true);
    expect(kept()).toEqual(fromLogs());
  });

  it("are rebuilt from the start when half of a build is missing", async () => {
    addLogs(100);
    expect(await buildSlices(30, 1)).toBe("building");
    db.run("DROP TABLE review_totals_build");
    expect(reviewTotalsState(schema())).toBe("rebuild");
    expect(ensureReviewTotals(db)).toBe("current");
    expect(kept()).toEqual(fromLogs());
  });

  it("only keep counted rows up while building", () => {
    expect(REVIEW_TOTALS_BUILD_TRIGGER_SQL.every((sql) => /WHEN (NEW|OLD)\.rowid <= \(SELECT cursor FROM review_totals_build\)/.test(sql))).toBe(true);
  });
});

describe("statistics from kept totals", () => {
  // Only the review pass reads the database here.
  function statisticsOver(database: Database): StatisticsService {
    const service: Pick<IDatabaseService, "querySql"> = {
      querySql: async <T>(sql: string, params: SqlValue[] = []) => {
        const result = database.exec(sql, params)[0];
        if (!result) return [];
        return result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) as T[];
      },
    };
    return new StatisticsService(service as IDatabaseService, DEFAULT_SETTINGS);
  }

  it.each([
    ["every deck", [] as string[]],
    ["one deck", ["deck_b"]],
    ["two decks", ["deck_a", "deck_c"]],
  ])("give what summing the logs gives, for %s", async (_name, deckIds) => {
    addLogs(400);
    const summed = await statisticsOver(db).getTrueRetentionStats(deckIds);
    ensureReviewTotals(db);
    const read = jest.spyOn(db, "exec");
    const fromTotals = await statisticsOver(db).getTrueRetentionStats(deckIds);
    expect(fromTotals).toEqual(summed);
    expect(read.mock.calls.some(([sql]) => sql.includes("FROM review_totals"))).toBe(true);
    expect(read.mock.calls.some(([sql]) => sql.includes("FROM review_logs"))).toBe(false);
    expect(summed.all.total).toBeGreaterThan(0);
  });

  it("sum the logs while a build is under way", async () => {
    addLogs(300);
    const summed = await statisticsOver(db).getTrueRetentionStats([]);
    expect(await buildSlices(50, 2)).toBe("building");
    const read = jest.spyOn(db, "exec");
    expect(await statisticsOver(db).getTrueRetentionStats([])).toEqual(summed);
    expect(read.mock.calls.some(([sql]) => sql.includes("FROM review_totals"))).toBe(false);
  });

  it("give the same study time, all time and lately", async () => {
    addLogs(300);
    // Some this week, some earlier this month, so all time, month and week all differ.
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    db.run(`UPDATE review_logs SET reviewed_at = ? WHERE rowid % 10 = 0`, [daysAgo(3)]);
    db.run(`UPDATE review_logs SET reviewed_at = ? WHERE rowid % 10 = 5`, [daysAgo(15)]);
    const summed = await statisticsOver(db).getStudyStats();
    ensureReviewTotals(db);
    const read = jest.spyOn(db, "exec");
    expect(await statisticsOver(db).getStudyStats()).toEqual(summed);
    expect(read.mock.calls.some(([sql]) => /SUM\(time_ms\)/.test(sql))).toBe(true);
    expect(summed.pastWeekHours).toBeGreaterThan(0);
    expect(summed.pastMonthHours).toBeGreaterThan(summed.pastWeekHours);
    expect(summed.totalHours).toBeGreaterThan(summed.pastMonthHours);
  });
});

/** FNV-1a over the rules: any change to them, layout included, needs REVIEW_TOTALS_VERSION bumped and this pin renewed. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16);
}

it("change only with a new version", () => {
  const rules = [...REVIEW_TOTALS_TRIGGER_SQL, ...REVIEW_TOTALS_BUILD_TRIGGER_SQL, REVIEW_TOTALS_FROM_LOGS_SQL].join("\n");
  expect({ version: REVIEW_TOTALS_VERSION, rules: fingerprint(rules) }).toEqual({ version: 1, rules: "d19a6a7a" });
});
