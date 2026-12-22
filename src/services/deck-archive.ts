import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { SqlJsValue } from "../database/sql-types";
import type { RawDatabase } from "./FlashcardSynchronizer";
import type { DeckArchiveOp } from "./SyncLog.types";

/** Newer wins, so an old archive arriving late never undoes an unarchive. */
export const UPSERT_DECK_ARCHIVE_SQL = `
  INSERT INTO deck_archives (deck_id, archived_at, modified) VALUES (?, ?, ?)
  ON CONFLICT(deck_id) DO UPDATE SET archived_at = excluded.archived_at, modified = excluded.modified
  WHERE excluded.modified > deck_archives.modified`;

type ArchiveStore = Pick<IDatabaseService, "querySql" | "executeSql">;

interface ArchiveRow {
  archived_at: string | null;
  modified: string;
}

async function archiveRow(db: ArchiveStore, deckId: string): Promise<ArchiveRow | null> {
  const rows = await db.querySql<ArchiveRow>("SELECT archived_at, modified FROM deck_archives WHERE deck_id = ?", [deckId], {
    asObject: true,
  });
  return rows[0] ?? null;
}

/** Stores a deck's archive state and returns the op other devices need; its cards and schedule stay untouched. */
export async function writeDeckArchive(
  db: ArchiveStore,
  deckId: string,
  archivedAt: string | null,
  now: string
): Promise<DeckArchiveOp> {
  // An undo can land in the same millisecond as the change it takes back, and must still win.
  const last = (await archiveRow(db, deckId))?.modified;
  const at = last && last >= now ? new Date(Date.parse(last) + 1).toISOString() : now;
  await db.executeSql(UPSERT_DECK_ARCHIVE_SQL, [deckId, archivedAt, at]);
  return { o: "deck_archive", p: { deckId, archivedAt, at } };
}

/** Carries the archive state along when a renamed note's deck takes a new id. */
export async function moveDeckArchive(db: ArchiveStore, from: string, to: string, now: string): Promise<DeckArchiveOp[]> {
  if (from === to) return [];
  const archivedAt = (await archiveRow(db, from))?.archived_at ?? null;
  const target = (await archiveRow(db, to))?.archived_at ?? null;
  const ops: DeckArchiveOp[] = [];
  if (archivedAt !== target) ops.push(await writeDeckArchive(db, to, archivedAt, now));
  if (archivedAt !== null) ops.push(await writeDeckArchive(db, from, null, now));
  return ops;
}

/** Folds another database's archive states into this one, newer winning. */
export function mergeDeckArchives(db: RawDatabase, remote: RawDatabase): void {
  const rows: SqlJsValue[][] = [];
  try {
    const read = remote.prepare("SELECT deck_id, archived_at, modified FROM deck_archives");
    try {
      while (read.step()) rows.push(read.get());
    } finally {
      read.free();
    }
  } catch {
    // The other copy predates archiving.
    return;
  }
  for (const row of rows) db.run(UPSERT_DECK_ARCHIVE_SQL, row);
}

/** Cards of a deck that fell due after it was archived; unarchived, they show as late. */
export async function countDueSinceArchived(
  db: Pick<IDatabaseService, "querySql">,
  deckId: string,
  archivedAt: string,
  now: Date = new Date()
): Promise<number> {
  const rows = await db.querySql<{ n: number }>(
    `SELECT COUNT(*) AS n FROM flashcards
     WHERE deck_id = ? AND state = 'review' AND suspended_at IS NULL AND due_date > ? AND due_date <= ?`,
    [deckId, archivedAt, now.toISOString()],
    { asObject: true }
  );
  return rows[0]?.n ?? 0;
}
