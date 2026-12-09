import initSqlJs, { type Database } from "sql.js";
import { CREATE_TABLES_SQL } from "../schemas";
import { DEFAULT_PROFILE_ID } from "../types";
import { foldDeckSpellings } from "../deck-spellings";
import { generateDeckId } from "../../utils/hash";

const NOW = "2026-12-09T00:00:00.000Z";
const NFC = "00 Inbox/Höhere Ableitungen.md".normalize("NFC");
const NFD = NFC.normalize("NFD");
// The id an NFD listing gave before deck ids were hashed from NFC.
const NFD_ID = "deck_6t6tzp";

let db: Database;

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(CREATE_TABLES_SQL);
  // Production sessions run without foreign keys.
  db.run("PRAGMA foreign_keys = OFF");
});

afterEach(() => db.close());

function addDeck(id: string, path: string, created = NOW, lastSyncedMtime = 0): void {
  db.run(
    `INSERT INTO decks (id, name, filepath, tag, profile_id, created, modified, last_synced_mtime)
     VALUES (?, ?, ?, '#decks', ?, ?, ?, ?)`,
    [id, path.slice(path.lastIndexOf("/") + 1, -3), path, DEFAULT_PROFILE_ID, created, NOW, lastSyncedMtime]
  );
}

function addCards(deckId: string, path: string, ids: string[]): void {
  for (const id of ids) {
    db.run(
      `INSERT INTO flashcards (id, deck_id, front, back, type, source_file, content_hash, state,
         due_date, interval, repetitions, created, modified)
       VALUES (?, ?, ?, 'back', 'header-paragraph', ?, 'h', 'review', ?, 1440, 3, ?, ?)`,
      [id, deckId, `front ${id}`, path, NOW, NOW, NOW]
    );
  }
}

function rows(sql: string, params: (string | number)[] = []): (string | number | null)[][] {
  return (db.exec(sql, params)[0]?.values ?? []) as (string | number | null)[][];
}

describe("generateDeckId", () => {
  it("gives both spellings of one path the same id", () => {
    expect(generateDeckId(NFD)).toBe(generateDeckId(NFC));
    expect(generateDeckId(NFC)).toBe("deck_ft82fo");
  });
});

describe("foldDeckSpellings", () => {
  it("moves a decomposed twin's cards into the NFC deck and removes only the emptied row", () => {
    addDeck(generateDeckId(NFC), NFC, "2026-12-06T17:59:55.800Z", 1765000000);
    addCards(generateDeckId(NFC), NFC, ["card_new"]);
    addDeck(NFD_ID, NFD, "2026-10-06T10:58:14.796Z", 0);
    addCards(NFD_ID, NFD, Array.from({ length: 15 }, (_, i) => `card_${i}`));
    db.run(
      `INSERT INTO review_sessions (id, deck_id, started_at, goal_total, done_unique)
       VALUES ('session_1', ?, ?, 1, 1)`,
      [NFD_ID, NOW]
    );

    expect(foldDeckSpellings(db)).toBe(1);

    expect(rows("SELECT id, filepath, created, last_synced_mtime FROM decks")).toEqual([
      [generateDeckId(NFC), NFC, "2026-10-06T10:58:14.796Z", 0],
    ]);
    expect(rows("SELECT COUNT(*) FROM flashcards")).toEqual([[16]]);
    expect(rows("SELECT DISTINCT deck_id, source_file FROM flashcards")).toEqual([[generateDeckId(NFC), NFC]]);
    expect(rows("SELECT deck_id FROM review_sessions")).toEqual([[generateDeckId(NFC)]]);
  });

  it("renames a decomposed deck without a twin in place", () => {
    addDeck(NFD_ID, NFD, "2026-10-06T10:58:14.796Z");
    addCards(NFD_ID, NFD, ["card_a", "card_b"]);

    expect(foldDeckSpellings(db)).toBe(1);

    expect(rows("SELECT id, name, filepath, created FROM decks")).toEqual([
      [generateDeckId(NFC), "Höhere Ableitungen".normalize("NFC"), NFC, "2026-10-06T10:58:14.796Z"],
    ]);
    expect(rows("SELECT COUNT(*) FROM flashcards WHERE deck_id = ?", [generateDeckId(NFC)])).toEqual([[2]]);
  });

  it("leaves NFC decks and directory decks alone", () => {
    addDeck(generateDeckId(NFC), NFC);
    addCards(generateDeckId(NFC), NFC, ["card_a"]);
    addDeck("deck_dir_x", "decks-directory:pkg/Übung".normalize("NFD"));

    expect(foldDeckSpellings(db)).toBe(0);
    expect(rows("SELECT COUNT(*) FROM decks")).toEqual([[2]]);
  });

  it("keeps a decomposed deck whose NFC id belongs to another note", () => {
    addDeck(generateDeckId(NFC), "Some other note.md");
    addDeck(NFD_ID, NFD);
    addCards(NFD_ID, NFD, ["card_a"]);

    expect(foldDeckSpellings(db)).toBe(0);
    expect(rows("SELECT id FROM decks ORDER BY id")).toEqual([[NFD_ID], [generateDeckId(NFC)]].sort());
    expect(rows("SELECT deck_id FROM flashcards")).toEqual([[NFD_ID]]);
  });
});
