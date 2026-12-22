/**
 * Tag of a deck whose note no longer carries the deck tag. Its row, cards and history
 * stay, so the tag coming back restores it intact, but it is not listed or studied.
 */
export const UNTAGGED = "";

/** The ids of those decks, for a `NOT IN` in any query that spans every deck. */
export const UNTAGGED_DECK_IDS = `SELECT id FROM decks WHERE tag = '${UNTAGGED}'`;

export function isUntagged(deck: { tag: string }): boolean {
  return deck.tag === UNTAGGED;
}
