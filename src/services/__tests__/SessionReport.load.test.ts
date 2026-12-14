import initSqlJs, { type Database, type SqlValue } from "sql.js";
import { CREATE_TABLES_SQL } from "../../database/schemas";
import type { Flashcard } from "../../database/types";
import { loadSessionReport } from "../SessionReport";

let db: Database;

async function querySql<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
  const result = db.exec(sql, params)[0];
  if (!result) return [];
  return result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) as T[];
}

async function getFlashcardById(id: string): Promise<Flashcard | null> {
  const [row] = await querySql<{ id: string; front: string; state: string }>("SELECT id, front, state FROM flashcards WHERE id = ?", [id]);
  return row ? ({ id: row.id, front: row.front, state: row.state } as Flashcard) : null;
}

const service = { querySql, getFlashcardById } as unknown as Parameters<typeof loadSessionReport>[0];

function card(id: string): void {
  db.run(
    `INSERT INTO flashcards (id, deck_id, front, back, type, source_file, content_hash, state, due_date, interval, created, modified)
     VALUES (?, 'd', ?, 'A', 'header-paragraph', 'x.md', 'h', 'review', '2026-01-01', 0, '2026-01-01', '2026-01-01')`,
    [id, `Q ${id}`]
  );
}

function log(id: string, cardId: string, session: string, at: string, rating: [number, string], oldState: string): void {
  db.run(
    `INSERT INTO review_logs (id, flashcard_id, session_id, last_reviewed_at, reviewed_at, rating, rating_label, time_elapsed_ms,
       old_state, old_repetitions, old_lapses, old_stability, old_difficulty, new_state, new_repetitions, new_lapses,
       new_stability, new_difficulty, old_interval_minutes, new_interval_minutes, old_due_at, new_due_at,
       elapsed_days, retrievability, request_retention, maximum_interval_days, min_minutes, fsrs_weights_version, scheduler_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, 4000, ?, 0, 0, 0, 0, 'review', 1, 0, 1, 5, 0, 10, ?, ?, 0, 1, 0.9, 36500, 1, 'v', 'v')`,
    [id, cardId, session, at, at, rating[0], rating[1], oldState, at, at]
  );
}

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.exec(CREATE_TABLES_SQL);
  db.run(
    "INSERT INTO decks (id, name, filepath, tag, last_reviewed, profile_id, created, modified) VALUES ('d', 'd', 'd.md', '#decks', NULL, 'profile_default', '2026-01-01', '2026-01-01')"
  );
});

afterEach(() => db.close());

describe("a finished session's report from its logs", () => {
  it("counts the session's answers, new cards and misses", async () => {
    for (const id of ["a", "b", "c"]) card(id);
    db.run(
      "INSERT INTO review_sessions (id, deck_id, started_at, ended_at, goal_total, done_unique) VALUES ('s1', 'd', '2026-12-01T10:00:00.000Z', '2026-12-01T10:05:00.000Z', 3, 3)"
    );
    log("l1", "a", "s1", "2026-12-01T10:01:00.000Z", [1, "again"], "new");
    log("l2", "b", "s1", "2026-12-01T10:02:00.000Z", [3, "good"], "review");
    log("l3", "a", "s1", "2026-12-01T10:03:00.000Z", [3, "good"], "review");
    log("l4", "c", "other", "2026-12-01T10:04:00.000Z", [4, "easy"], "review");

    const loaded = await loadSessionReport(service, "s1");
    const report = loaded?.report;
    expect(loaded?.cards.map((c) => c.id)).toEqual(["a", "b"]);
    expect(report).toMatchObject({ kind: "complete", cards: 2, answers: 3, newCards: 1, reviewCards: 1, elapsedMs: 300_000 });
    expect(report?.missed.map((m) => m.card.id)).toEqual(["a"]);
  });

  it("is null for a session with nothing on file", async () => {
    expect(await loadSessionReport(service, "missing")).toBeNull();
  });
});
