import type { Flashcard } from "../database/types";

interface EditedSides {
  type: Flashcard["type"];
  front?: string;
  back?: string;
}

/**
 * The back to store on a card's row before its note is read again, when an edit changed both sides.
 * The sync only knows a renamed card by its back; null when it needs no help.
 */
export function backForRenamedCard(card: Flashcard, edits: EditedSides): string | null {
  if (card.id.startsWith("rcard_") || (card.type !== "header-paragraph" && card.type !== "table")) return null;
  if (edits.type !== card.type || edits.front === undefined || edits.back === undefined) return null;
  const back = edits.back.trim();
  return back !== "" && edits.front.trim() !== card.front && back !== card.back ? back : null;
}
