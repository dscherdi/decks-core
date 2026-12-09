import type { RawDatabase } from "../services/FlashcardSynchronizer";
import type { SqlJsValue } from "./sql-types";
import { isDirectoryDeckPath } from "../services/directory/ids";
import { generateDeckId } from "../utils/hash";

function select(db: RawDatabase, sql: string, params: SqlJsValue[] = []): SqlJsValue[][] {
  const stmt = db.prepare(sql);
  try {
    if (params.length > 0) stmt.bind(params);
    const rows: SqlJsValue[][] = [];
    while (stmt.step()) rows.push(stmt.get());
    return rows;
  } finally {
    stmt.free();
  }
}

/**
 * Moves each deck stored under a non-NFC spelling of its note's path onto the NFC deck.
 * Cards and sessions move with it and no card is deleted; returns how many decks moved.
 */
export function foldDeckSpellings(db: RawDatabase): number {
  const stale = select(db, "SELECT id, filepath, name, created FROM decks")
    .map(([id, filepath, name, created]) => ({
      id: String(id),
      filepath: String(filepath),
      name: String(name),
      created: String(created),
    }))
    .filter((deck) => !isDirectoryDeckPath(deck.filepath) && deck.filepath.normalize("NFC") !== deck.filepath);
  let folded = 0;
  for (const deck of stale) {
    const path = deck.filepath.normalize("NFC");
    const twin = select(db, "SELECT id FROM decks WHERE filepath = ?", [path])[0]?.[0];
    const target = twin === undefined ? generateDeckId(path) : String(twin);
    // An id another note's deck holds is that note's; this deck stays as it is.
    if (twin === undefined && target !== deck.id && select(db, "SELECT 1 FROM decks WHERE id = ?", [target]).length > 0) {
      continue;
    }
    db.run("SAVEPOINT fold_deck_spelling");
    try {
      if (twin !== undefined) {
        db.run("UPDATE decks SET created = MIN(created, ?), last_synced_mtime = 0 WHERE id = ?", [deck.created, target]);
      } else if (target === deck.id) {
        db.run("UPDATE decks SET name = ?, filepath = ?, last_synced_mtime = 0 WHERE id = ?", [
          deck.name.normalize("NFC"),
          path,
          deck.id,
        ]);
      } else {
        const rest = select(db, "SELECT name FROM pragma_table_info('decks')")
          .map(([column]) => String(column))
          .filter((column) => !["id", "name", "filepath", "last_synced_mtime"].includes(column))
          .join(", ");
        db.run(
          `INSERT INTO decks (id, name, filepath, last_synced_mtime, ${rest}) SELECT ?, ?, ?, 0, ${rest} FROM decks WHERE id = ?`,
          [target, deck.name.normalize("NFC"), path, deck.id]
        );
      }
      db.run("UPDATE flashcards SET deck_id = ?, source_file = ? WHERE deck_id = ?", [target, path, deck.id]);
      db.run("UPDATE review_sessions SET deck_id = ? WHERE deck_id = ?", [target, deck.id]);
      if (target !== deck.id) db.run("DELETE FROM decks WHERE id = ?", [deck.id]);
      db.run("RELEASE fold_deck_spelling");
    } catch (error) {
      db.run("ROLLBACK TO fold_deck_spelling");
      db.run("RELEASE fold_deck_spelling");
      throw error;
    }
    folded++;
  }
  return folded;
}
