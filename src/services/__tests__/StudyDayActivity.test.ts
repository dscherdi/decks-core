import initSqlJs, { type Database, type SqlValue } from "sql.js";
import type { IDatabaseService } from "../../database/DatabaseService.interface";
import { CREATE_TABLES_SQL } from "../../database/schemas";
import { DEFAULT_SETTINGS } from "../../settings";
import { studyStreak } from "../../utils/streak";
import { StatisticsService } from "../StatisticsService";

let db: Database;
let logId = 0;

async function querySql<T>(sql: string, params: SqlValue[] = [], options?: { asObject?: boolean }): Promise<T[]> {
  const result = db.exec(sql, params)[0];
  if (!result) return [];
  if (!options?.asObject) return result.values as T[];
  return result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) as T[];
}

function stats(nextDayStartsAt: number): StatisticsService {
  const settings = { ...DEFAULT_SETTINGS, review: { ...DEFAULT_SETTINGS.review, nextDayStartsAt } };
  return new StatisticsService({ querySql } as unknown as IDatabaseService, settings);
}

function review(at: Date): void {
  logId += 1;
  db.run(
    `INSERT INTO review_logs (id, flashcard_id, last_reviewed_at, reviewed_at, rating, rating_label, time_elapsed_ms,
      old_state, old_stability, new_state, new_stability, old_interval_minutes, new_interval_minutes, old_due_at, new_due_at,
      elapsed_days, retrievability, request_retention, maximum_interval_days, min_minutes, fsrs_weights_version, scheduler_version)
     VALUES (?, 'card', ?, ?, 3, 'good', 1000, 'review', 1, 'review', 2, 0, 0, ?, ?, 1, 0.9, 0.9, 36500, 1, 'fsrs-7', 'fsrs-7')`,
    [`log_${logId}`, at.toISOString(), at.toISOString(), at.toISOString(), at.toISOString()]
  );
}

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.exec(CREATE_TABLES_SQL);
});

afterEach(() => db.close());

describe("study-day activity", () => {
  it("counts a review before the day-start hour on the day before", async () => {
    const now = new Date(2026, 11, 16, 12, 0);
    review(new Date(2026, 11, 15, 21, 0));
    review(new Date(2026, 11, 16, 1, 30));
    review(new Date(2026, 11, 16, 9, 0));
    const byStudyDay = await stats(4).getReviewCountsByDate(30, [], now);
    expect(byStudyDay.get("2026-12-15")).toBe(2);
    expect(byStudyDay.get("2026-12-16")).toBe(1);
    const byCalendarDay = await stats(0).getReviewCountsByDate(30, [], now);
    expect(byCalendarDay.get("2026-12-15")).toBe(1);
    expect(byCalendarDay.get("2026-12-16")).toBe(2);
  });

  it("keeps a streak alive through a day not studied yet, and counts the longest run", () => {
    const counts = new Map([
      ["2026-12-10", 4],
      ["2026-12-11", 2],
      ["2026-12-12", 1],
      ["2026-12-14", 3],
      ["2026-12-15", 5],
    ]);
    expect(studyStreak(counts, "2026-12-16")).toEqual({ current: 2, longest: 3, daysStudied: 5 });
    expect(studyStreak(counts, "2026-12-17")).toEqual({ current: 0, longest: 3, daysStudied: 5 });
    expect(studyStreak(new Map(), "2026-12-16")).toEqual({ current: 0, longest: 0, daysStudied: 0 });
  });
});
