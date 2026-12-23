import type { RawDatabase } from "../services/FlashcardSynchronizer";
import { columnsOf, noteOrderColumnStatements } from "./note-order";
import { CARD_TAGS_SQL, DECK_ARCHIVES_SQL, STUDY_GOALS_SQL } from "./schemas";

/** Every column added by idempotent ALTER instead of a schema bump that a database lacks; a missing table gets none. */
export function addedColumnStatements(
  flashcardColumns: readonly string[],
  profileColumns: readonly string[],
  aiSessionColumns: readonly string[] = [],
  aiStagedColumns: readonly string[] = [],
  goalColumns: readonly string[] = []
): string[] {
  const statements = noteOrderColumnStatements(flashcardColumns, profileColumns);
  if (profileColumns.length > 0 && !profileColumns.includes("cloze_group_by_line")) {
    statements.push("ALTER TABLE deckprofiles ADD COLUMN cloze_group_by_line INTEGER NOT NULL DEFAULT 0");
  }
  if (profileColumns.length > 0 && !profileColumns.includes("inline_cards")) {
    statements.push("ALTER TABLE deckprofiles ADD COLUMN inline_cards INTEGER NOT NULL DEFAULT 0");
  }
  if (profileColumns.length > 0 && !profileColumns.includes("group_daily_limits")) {
    statements.push("ALTER TABLE deckprofiles ADD COLUMN group_daily_limits INTEGER NOT NULL DEFAULT 0");
  }
  if (profileColumns.length > 0 && !profileColumns.includes("bury_related_cards")) {
    statements.push("ALTER TABLE deckprofiles ADD COLUMN bury_related_cards INTEGER NOT NULL DEFAULT 0");
  }
  if (aiSessionColumns.length > 0 && !aiSessionColumns.includes("notebook")) {
    statements.push("ALTER TABLE ai_sessions ADD COLUMN notebook TEXT");
  }
  if (aiStagedColumns.length > 0 && !aiStagedColumns.includes("source_key")) {
    statements.push("ALTER TABLE ai_staged_cards ADD COLUMN source_key TEXT");
  }
  for (const column of ["level", "fill"]) {
    if (goalColumns.length > 0 && !goalColumns.includes(column)) statements.push(`ALTER TABLE study_goals ADD COLUMN ${column} TEXT`);
  }
  return statements;
}

/** Idempotent; for databases created before these columns, or the archive, card tag and goal tables, existed. */
export function ensureAddedColumns(db: RawDatabase): void {
  const statements = addedColumnStatements(
    columnsOf(db, "flashcards"),
    columnsOf(db, "deckprofiles"),
    columnsOf(db, "ai_sessions"),
    columnsOf(db, "ai_staged_cards"),
    columnsOf(db, "study_goals")
  );
  for (const sql of statements) {
    db.run(sql);
  }
  db.run(DECK_ARCHIVES_SQL);
  db.run(CARD_TAGS_SQL);
  db.run(STUDY_GOALS_SQL);
}
