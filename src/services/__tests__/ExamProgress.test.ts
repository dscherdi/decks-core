import initSqlJs, { type Database, type SqlValue } from "sql.js";
import { CREATE_TABLES_SQL } from "../../database/schemas";
import {
  addReadiness,
  emptyReadiness,
  loadExamAttempts,
  loadExamReadiness,
  readinessLevel,
  readinessPercent,
} from "../ExamProgress";

let db: Database;

async function querySql<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
  const result = db.exec(sql, params)[0];
  if (!result) return [];
  return result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) as T[];
}

const service = { querySql } as unknown as Parameters<typeof loadExamReadiness>[0];

function deck(id: string): void {
  db.run(
    `INSERT INTO decks (id, name, filepath, tag, last_reviewed, profile_id, created, modified) VALUES (?, ?, ?, '#decks', NULL, 'profile_default', '2026-01-01', '2026-01-01')`,
    [id, id, `${id}.md`]
  );
}

function card(id: string, deckId: string, type = "header-paragraph", suspended = false): void {
  db.run(
    `INSERT INTO flashcards (id, deck_id, front, back, type, source_file, content_hash, state, due_date, interval, created, modified, suspended_at)
     VALUES (?, ?, 'Q', 'A', ?, 'x.md', 'h', 'new', '2026-01-01', 0, '2026-01-01', '2026-01-01', ?)`,
    [id, deckId, type, suspended ? "2026-01-02" : null]
  );
}

function attempt(id: string, deckKey: string, endedAt: string, score: number, answers: [string, number][]): void {
  db.run(
    `INSERT INTO exam_sessions (id, deck_key, deck_kind, started_at, ended_at, config_json, question_count, correct_count, score_pct, passed, duration_ms, created)
     VALUES (?, ?, 'file', ?, ?, '{}', ?, ?, ?, ?, 1000, ?)`,
    [id, deckKey, endedAt, endedAt, answers.length, answers.filter(([, ok]) => ok).length, score, score >= 60 ? 1 : 0, endedAt]
  );
  answers.forEach(([cardId, ok], i) => {
    db.run(
      `INSERT INTO exam_answers (id, session_id, flashcard_id, ordinal, question_type, grading_method, prompt, correct_answer, given_answer, is_correct, time_ms, created)
       VALUES (?, ?, ?, ?, 'type-in', 'exact', 'Q', 'A', 'A', ?, 100, ?)`,
      [`${id}:${i}`, id, cardId, i, ok, endedAt]
    );
  });
}

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.exec(CREATE_TABLES_SQL);
});

afterEach(() => db.close());

describe("exam readiness", () => {
  it("ranks a question by its last two attempts", () => {
    expect(readinessLevel([])).toBe("untried");
    expect(readinessLevel([false, true])).toBe("missed");
    expect(readinessLevel([true])).toBe("correct");
    expect(readinessLevel([true, false])).toBe("correct");
    expect(readinessLevel([true, true, false])).toBe("secure");
  });

  it("counts each deck's askable questions, the latest answer deciding", async () => {
    deck("exam");
    deck("other");
    for (const id of ["a", "b", "c", "d", "e"]) card(id, "exam");
    card("img", "exam", "image-occlusion");
    card("off", "exam", "header-paragraph", true);
    card("o1", "other");
    attempt("s1", "exam", "2026-12-01T10:00:00.000Z", 50, [["a", 1], ["b", 1], ["c", 1], ["d", 0], ["off", 1]]);
    attempt("s2", "exam", "2026-12-05T10:00:00.000Z", 75, [["a", 1], ["b", 0], ["c", 1], ["d", 1]]);

    const readiness = await loadExamReadiness(service, ["exam", "other"]);
    expect(readiness.get("exam")).toEqual({ secure: 2, correct: 1, missed: 1, untried: 1 });
    expect(readiness.get("other")).toEqual({ secure: 0, correct: 0, missed: 0, untried: 1 });
    expect(readinessPercent(readiness.get("exam")!)).toBe(60);
  });

  it("counts an exercise right only when every part of it was", async () => {
    deck("exam");
    card("ex", "exam", "multiple-choice");
    db.run(
      `INSERT INTO exam_sessions (id, deck_key, deck_kind, started_at, ended_at, config_json, question_count, correct_count, score_pct, passed, duration_ms, created)
       VALUES ('s1', 'exam', 'file', 't', '2026-12-01', '{}', 2, 1, 50, 0, 1, 't')`
    );
    for (const [i, ok] of [[0, 1], [1, 0]]) {
      db.run(
        `INSERT INTO exam_answers (id, session_id, flashcard_id, ordinal, question_type, grading_method, prompt, correct_answer, given_answer, is_correct, time_ms, created)
         VALUES (?, 's1', 'ex', ?, 'type-in', 'exact', 'Q', 'A', 'A', ?, 1, 't')`,
        [`s1:${i}`, i, ok]
      );
    }
    expect((await loadExamReadiness(service, ["exam"])).get("exam")).toEqual({ secure: 0, correct: 0, missed: 1, untried: 0 });
  });

  it("ignores answers whose attempt never ended", async () => {
    deck("exam");
    card("a", "exam");
    db.run(
      `INSERT INTO exam_answers (id, session_id, flashcard_id, ordinal, question_type, grading_method, prompt, correct_answer, given_answer, is_correct, time_ms, created)
       VALUES ('open:0', 'open', 'a', 0, 'type-in', 'exact', 'Q', 'A', 'A', 1, 1, 't')`
    );
    expect((await loadExamReadiness(service, ["exam"])).get("exam")).toEqual({ secure: 0, correct: 0, missed: 0, untried: 1 });
  });

  it("lists the latest attempts across several keys", async () => {
    deck("exam");
    card("a", "exam");
    attempt("s1", "exam", "2026-12-01T10:00:00.000Z", 40, [["a", 0]]);
    attempt("s2", "#group", "2026-12-03T10:00:00.000Z", 80, [["a", 1]]);
    attempt("s3", "elsewhere", "2026-12-04T10:00:00.000Z", 90, [["a", 1]]);
    const attempts = await loadExamAttempts(service, ["exam", "#group"], 5);
    expect(attempts.map((a) => [a.deckKey, a.scorePct, a.passed])).toEqual([
      ["#group", 80, true],
      ["exam", 40, false],
    ]);
  });

  it("adds readiness across decks", () => {
    const sum = addReadiness(addReadiness(emptyReadiness(), { secure: 1, correct: 2, missed: 0, untried: 3 }), {
      secure: 1,
      correct: 0,
      missed: 4,
      untried: 1,
    });
    expect(sum).toEqual({ secure: 2, correct: 2, missed: 4, untried: 4 });
    expect(readinessPercent(emptyReadiness())).toBe(0);
  });
});
