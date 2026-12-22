import { stripAnchorTokens } from "./anchors";
import { isUnderTag, normalizeTag } from "./deck-tags";
import { noteHeadings } from "./section-decks";
import { TAG_SOURCE } from "./tag-syntax";

/** The heading tag that makes a reverse for every card in its section. */
export const DEFAULT_REVERSE_TAG = "#reverse";

/** The global parsing settings the reverse tag is read from; an empty `reverseTag` turns it off. */
export interface ReverseTagSettings {
  reverseTag?: string;
  deckTag?: string;
}

/** Whether `tag` can be the reverse tag: tag syntax, and not a deck tag, which would limit the deck to its section. */
export function isValidReverseTag(tag: string, deckTag?: string): boolean {
  const bare = tag.trim().replace(/^#/, "");
  const match = new RegExp(TAG_SOURCE, "u").exec(`#${bare}`);
  if (!match || match[1] !== bare || bare.endsWith("/")) return false;
  return !deckTag || !isUnderTag(normalizeTag(bare), normalizeTag(deckTag));
}

/** The reverse tag as parsed cards carry tags (lowercase, no `#`), or undefined when it is off. */
export function reverseTagFrom(parsing: ReverseTagSettings | undefined): string | undefined {
  const tag = parsing?.reverseTag ?? DEFAULT_REVERSE_TAG;
  return isValidReverseTag(tag, parsing?.deckTag) ? normalizeTag(tag).slice(1) : undefined;
}

/** Turns the reverse tag on each card into its two-way mark; the tag is an instruction, so it leaves the card's tags. */
export function applyReverseTag<T extends { tags: string[]; bidirectional?: boolean }>(
  cards: T[],
  reverseTag: string | undefined
): T[] {
  if (!reverseTag) return cards;
  for (const card of cards) {
    if (!card.tags.includes(reverseTag)) continue;
    card.bidirectional = true;
    card.tags = card.tags.filter((tag) => tag !== reverseTag);
  }
  return cards;
}

/** Whether the heading at or above `line`, or one of its parents, carries the reverse tag. */
export function underReverseHeading(
  lines: readonly string[],
  line: number,
  reverseTag: string | undefined
): boolean {
  if (!reverseTag) return false;
  let level = 7;
  for (const heading of noteHeadings(lines).filter((h) => h.line <= line).reverse()) {
    if (heading.level >= level) continue;
    level = heading.level;
    if (hasReverseTag(stripAnchorTokens(lines[heading.line].replace(/^#{1,6}\s+/, "")), reverseTag)) return true;
  }
  return false;
}

/** Whether a text carries the reverse tag anywhere. */
export function hasReverseTag(text: string, reverseTag: string | undefined): boolean {
  if (!reverseTag) return false;
  for (const match of text.matchAll(new RegExp(TAG_SOURCE, "gu"))) {
    if (match[1].toLowerCase() === reverseTag) return true;
  }
  return false;
}
