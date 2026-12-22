import type { IDatabaseService } from "../database/DatabaseService.interface";
import { hadOtherClozeNumbers } from "../utils/cloze-scanner";

const FENCED_CLOZES_SQL = `SELECT deck_id, front, back FROM flashcards
  WHERE type = 'cloze' AND (front || back LIKE '%\`\`\`%' OR front || back LIKE '%~~~%')`;

/** Decks with cloze cards whose text has a highlight in a code block; only a fresh read of the note corrects them. */
export async function decksWithCodeBlockClozes(db: Pick<IDatabaseService, "querySql">): Promise<Set<string>> {
  const rows = await db.querySql<{ deck_id: string; front: string; back: string }>(FENCED_CLOZES_SQL, [], {
    asObject: true,
  });
  return new Set(
    rows.filter(({ front, back }) => hadOtherClozeNumbers(front) || hadOtherClozeNumbers(back)).map((row) => row.deck_id)
  );
}
