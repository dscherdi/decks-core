import { isUnderTag } from "./deck-tags";
import { stripAnchorTokens } from "./anchors";
import { TAG_SOURCE } from "./tag-syntax";

const HEADING_REGEX = /^(#{1,6})\s+(.*)$/;
const CODE_FENCE_REGEX = /^(`{3,}|~{3,})/;

export interface DeckHeading {
  line: number;
  level: number;
  /** The heading's tags under the base tag, with `#`. */
  deckTags: string[];
}

export interface NoteHeading {
  line: number;
  level: number;
}

function frontmatterEnd(lines: readonly string[]): number {
  if (lines[0]?.trim() !== "---") return -1;
  for (let i = 1; i < lines.length; i++) if (lines[i].trim() === "---") return i;
  return -1;
}

/** Every ATX heading outside frontmatter and fenced code, in order. */
export function noteHeadings(lines: readonly string[]): NoteHeading[] {
  const out: NoteHeading[] = [];
  let inCode = false;
  for (let i = frontmatterEnd(lines) + 1; i < lines.length; i++) {
    if (CODE_FENCE_REGEX.test(lines[i].trim())) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const match = HEADING_REGEX.exec(lines[i]);
    if (match) out.push({ line: i, level: match[1].length });
  }
  return out;
}

/** Headings carrying a tag under `baseTag`; those limit the deck to their sections. */
export function deckHeadings(lines: readonly string[], baseTag: string): DeckHeading[] {
  const base = `#${baseTag.replace(/^#/, "").replace(/\/+$/, "")}`;
  if (base === "#") return [];
  const out: DeckHeading[] = [];
  for (const heading of noteHeadings(lines)) {
    const text = stripAnchorTokens(HEADING_REGEX.exec(lines[heading.line])?.[2] ?? "");
    const deckTags: string[] = [];
    const tagRegex = new RegExp(TAG_SOURCE, "gu");
    for (let m = tagRegex.exec(text); m !== null; m = tagRegex.exec(text)) {
      const tag = `#${m[1]}`;
      if (isUnderTag(tag, base)) deckTags.push(tag);
    }
    if (deckTags.length > 0) out.push({ ...heading, deckTags });
  }
  return out;
}

export interface DeckSectionScope {
  /** Lines inside a deck section, in note order. */
  inScope: boolean[];
  /** Lines of the deck headings. */
  deckHeadingLines: Set<number>;
  /** Deck headings that are the card of their own section. */
  cardHeadingLines: Set<number>;
  /** The distinct deck tags the deck headings carry. */
  deckTags: string[];
}

/** The sections a note's deck headings limit it to, or null when it has none. A deck heading at or
 * below the parsed levels spans its body to its first subheading; others span their whole section. */
export function deckSectionRanges(
  lines: readonly string[],
  baseTag: string,
  options: { levels: readonly number[]; keepsBody?: (line: number) => boolean }
): DeckSectionScope | null {
  const decks = deckHeadings(lines, baseTag);
  if (decks.length === 0) return null;
  const headings = noteHeadings(lines);
  const titleMode = options.levels.includes(0);
  const deepest = Math.max(...options.levels);
  const inScope = lines.map(() => false);
  const cardHeadingLines = new Set<number>();
  for (const deck of decks) {
    const asCard = !titleMode && (options.levels.includes(deck.level) || deck.level > deepest);
    if (asCard) cardHeadingLines.add(deck.line);
    let end = lines.length;
    for (const next of headings) {
      if (next.line <= deck.line) continue;
      if (asCard ? !options.keepsBody?.(next.line) : next.level <= deck.level) {
        end = next.line;
        break;
      }
    }
    for (let i = deck.line; i < end; i++) inScope[i] = true;
  }
  return {
    inScope,
    deckHeadingLines: new Set(decks.map((d) => d.line)),
    cardHeadingLines,
    deckTags: Array.from(new Set(decks.flatMap((d) => d.deckTags))),
  };
}

/** The deck tags a note's deck headings carry; more than one means one profile still applies. */
export function deckHeadingTags(content: string, baseTag: string): string[] {
  return Array.from(new Set(deckHeadings(content.split("\n"), baseTag).flatMap((d) => d.deckTags)));
}

/** True when the note has a heading that limits the deck to its section. */
export function hasDeckHeading(content: string, baseTag: string): boolean {
  return deckHeadings(content.split("\n"), baseTag).length > 0;
}
