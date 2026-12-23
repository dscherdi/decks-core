import initSqlJs, { type Database, type SqlValue } from "sql.js";
import { CREATE_TABLES_SQL } from "../../database/schemas";
import { cardMastery, type Flashcard } from "../../database/types";
import {
  forecastBounds,
  loadDeckForecasts,
  loadDeckLevels,
  loadDeckOpenCountsAt,
  loadNodeNumbers,
  masteryPercent,
  summarizeCards,
  sumNodeLevels,
} from "../DeckNumbers";

const DAY = 86_400_000;
const NOW = new Date(2026, 10, 21, 15, 0);

let db: Database;

async function querySql<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
  const result = db.exec(sql, params)[0];
  if (!result) return [];
  return result.values.map((values) => Object.fromEntries(result.columns.map((column, i) => [column, values[i]]))) as T[];
}

const noCustomCards = async (): Promise<Flashcard[]> => [];
const service = { querySql, getFlashcardsForCustomDeck: noCustomCards } as unknown as Parameters<typeof loadNodeNumbers>[0];

type Shape = { state: "new" | "review"; stability?: number; due?: Date; suspended?: boolean };

function deck(id: string, cards: Shape[]): void {
  db.run(
    `INSERT INTO decks (id, name, filepath, tag, last_reviewed, profile_id, created, modified) VALUES (?, ?, ?, '#decks', NULL, 'profile_default', '2026-01-01', '2026-01-01')`,
    [id, id, `${id}.md`]
  );
  cards.forEach((card, i) =>
    db.run(
      `INSERT INTO flashcards (id, deck_id, front, back, type, source_file, content_hash, state, stability, due_date, interval, created, modified, suspended_at)
       VALUES (?, ?, 'Q', 'A', 'header-paragraph', 'x.md', 'h', ?, ?, ?, 0, '2026-01-01', '2026-01-01', ?)`,
      [`${id}-${i}`, id, card.state, card.stability ?? 0, (card.due ?? NOW).toISOString(), card.suspended ? NOW.toISOString() : null]
    )
  );
}

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.exec(CREATE_TABLES_SQL);
});

afterEach(() => db.close());

describe("deck numbers", () => {
  it("counts each deck's cards per maturity level", async () => {
    deck("bio", [
      { state: "new" },
      { state: "new" },
      { state: "review", stability: 0.4 },
      { state: "review", stability: 5 },
      { state: "review", stability: 21 },
      { state: "review", stability: 120 },
      { state: "review", stability: 400 },
    ]);
    const levels = (await loadDeckLevels(service)).get("bio");
    expect(levels?.count).toEqual({ new: 2, learning: 1, young: 1, mature: 1, strong: 1, mastered: 1 });
    expect(levels?.mastery.young).toBeCloseTo(cardMastery({ state: "review", stability: 5 }), 9);
    expect(levels && masteryPercent(levels)).toBe(41);
  });

  it("spreads review cards over the study days, overdue on today, suspended and new left out", async () => {
    deck("chem", [
      { state: "review", stability: 3, due: new Date(NOW.getTime() - 5 * DAY) },
      { state: "review", stability: 3, due: new Date(NOW.getTime() + 3_600_000) },
      { state: "review", stability: 3, due: new Date(NOW.getTime() + DAY) },
      { state: "review", stability: 3, due: new Date(NOW.getTime() + 13 * DAY) },
      { state: "review", stability: 3, due: new Date(NOW.getTime() + 30 * DAY) },
      { state: "review", stability: 3, due: new Date(NOW.getTime() + DAY), suspended: true },
      { state: "new", due: new Date(NOW.getTime() + DAY) },
    ]);
    const bounds = forecastBounds(NOW, 4);
    const days = (await loadDeckForecasts(service, bounds)).get("chem") ?? [];
    expect(days).toHaveLength(14);
    expect([days[0], days[1], days[13]]).toEqual([2, 1, 1]);
    expect(days.reduce((a, b) => a + b, 0)).toBe(4);
  });

  it("counts due and new cards at later instants, after buries lift", async () => {
    const HOUR = 3_600_000;
    deck("geo", [
      { state: "review", due: new Date(NOW.getTime() - DAY) },
      { state: "review", due: new Date(NOW.getTime() + 2 * HOUR) },
      { state: "review", due: new Date(NOW.getTime() + 5 * HOUR), suspended: true },
      { state: "new" },
      { state: "new" },
    ]);
    db.run(`UPDATE flashcards SET buried_until = ? WHERE id = 'geo-0'`, [new Date(NOW.getTime() + 3 * HOUR).toISOString()]);
    db.run(`UPDATE flashcards SET buried_until = ? WHERE id = 'geo-4'`, [new Date(NOW.getTime() + 6 * HOUR).toISOString()]);
    const bounds = [0, 2, 3, 6].map((h) => new Date(NOW.getTime() + h * HOUR).toISOString());
    const counts = (await loadDeckOpenCountsAt(service, bounds)).get("geo");
    expect(counts?.due).toEqual([0, 1, 2, 2]);
    expect(counts?.fresh).toEqual([1, 1, 1, 2]);
  });

  it("sums a folder's decks and leaves its exam decks out", async () => {
    deck("a", [{ state: "review", stability: 21, due: NOW }, { state: "new" }]);
    deck("b", [{ state: "review", stability: 400, due: new Date(NOW.getTime() + DAY) }]);
    deck("exam", [{ state: "new" }, { state: "new" }]);
    const bounds = forecastBounds(NOW, 4);
    const folder = { kind: "folder", deckIds: ["a", "b", "exam"] } as const;
    const numbers = await loadNodeNumbers(service, folder, bounds, new Set(["exam"]));
    expect(numbers.levels.count).toEqual({ new: 1, learning: 0, young: 0, mature: 1, strong: 0, mastered: 1 });
    expect([numbers.forecast[0], numbers.forecast[1]]).toEqual([1, 1]);
  });

  it("sums a node from levels loaded once for every deck", async () => {
    deck("a", [{ state: "review", stability: 21, due: NOW }, { state: "new" }]);
    deck("b", [{ state: "review", stability: 400, due: NOW }]);
    deck("exam", [{ state: "new" }]);
    const all = await loadDeckLevels(service);
    const folder = { kind: "folder", deckIds: ["a", "b", "exam"] } as const;
    const loaded = await loadNodeNumbers(service, folder, forecastBounds(NOW, 4), new Set(["exam"]));
    expect(sumNodeLevels(all, folder, new Set(["exam"]))).toEqual(loaded.levels);
    expect(sumNodeLevels(all, { kind: "leaf", deckIds: ["exam"] }, new Set(["exam"]))?.count.new).toBe(1);
    expect(sumNodeLevels(all, { kind: "leaf", deckIds: [], customDeck: {} as never })).toBeNull();
  });

  it("counts a card list in memory the same way", () => {
    const cards = [
      { state: "review", stability: 5, dueDate: NOW.toISOString(), suspendedAt: undefined },
      { state: "new", stability: 0, dueDate: NOW.toISOString(), suspendedAt: undefined },
    ] as const;
    const summary = summarizeCards(cards, forecastBounds(NOW, 4));
    expect(summary.levels.count.young).toBe(1);
    expect(summary.forecast[0]).toBe(1);
  });
});
