import type { SqlJsValue } from "../database/sql-types";
import type { RawDatabase } from "./FlashcardSynchronizer";
import { isDirectoryProfileId } from "./directory/profiles";

/** Switches added after the first release, which an older client drops while keeping the edit's timestamp. */
const LATE_SWITCHES = ["group_daily_limits", "bury_related_cards"] as const;

/** On an equal `modified`, a switch that is on in the other copy was lost here, never turned off. */
export function restoreLostProfileSwitches(db: RawDatabase, remote: RawDatabase): void {
  for (const column of LATE_SWITCHES) {
    const rows: SqlJsValue[][] = [];
    try {
      const read = remote.prepare(`SELECT id, modified FROM deckprofiles WHERE ${column} = 1 AND deleted_at IS NULL`);
      try {
        while (read.step()) rows.push(read.get());
      } finally {
        read.free();
      }
    } catch {
      // The other copy predates the column.
      continue;
    }
    for (const [id, modified] of rows) {
      if (isDirectoryProfileId(String(id))) continue;
      db.run(`UPDATE deckprofiles SET ${column} = 1 WHERE id = ? AND modified = ? AND deleted_at IS NULL AND ${column} = 0`, [
        id,
        modified,
      ]);
    }
  }
}
