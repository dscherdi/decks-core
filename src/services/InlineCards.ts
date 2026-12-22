import type { Flashcard } from "../database/types";
import { findFlashcardSegment } from "../utils/source-navigator";
import { applyReverseTag } from "../utils/reverse-tag";
import { wantsReverseCards } from "../utils/frontmatter";
import {
  maskInlineSpans,
  questionHasDelimiter,
  splitInlineCard,
  type InlineCardSplit,
  type InlineDelimiters,
} from "../utils/inline-cards";
import {
  decodeAnchorValue,
  encodeAnchorValue,
  formatAnchorToken,
  stripAnchorTokens,
  type AnchorToken,
} from "../utils/anchors";
import { carryRowToken } from "../utils/anchor-carry";
import { TAG_SOURCE } from "../utils/tag-syntax";
import { CanvasParser, type CanvasTextNode } from "./CanvasParser";
import { FlashcardParser, type ParsedFlashcard, type ParseOptions } from "./FlashcardParser";

export type CardHostKind = "heading" | "table-row" | "inline" | "line";

/** Where a card lives in its note: a line range [start, end) and what kind of host it is. */
export interface CardHost {
  kind: CardHostKind;
  start: number;
  end: number;
  /** Inline hosts only: the line as the parser split it. */
  split?: InlineCardSplit;
}

type LocatableCard = Pick<Flashcard, "id" | "type" | "front" | "back" | "breadcrumb" | "clozeOrder">;

const TABLE_ROW_REGEX = /^\|.*\|$/;
const HEADER_REGEX = /^#{1,6}\s+/;

/** A card's host, found the way the parser reads the note; pass it as the note holds it (a reverse card turned round).
 * `wholeText` reads the lines as one section, as for a canvas node. */
export function locateCardHost(
  lines: string[],
  card: LocatableCard,
  options: ParseOptions,
  context: { wholeText?: boolean } = {}
): CardHost | null {
  if (options.inline && (card.type === "table" || card.type === "cloze")) {
    const front = card.front.trim();
    const parsed = context.wholeText
      ? FlashcardParser.wholeTextInlineCards(lines.join("\n"), options.inline, options.cloze === true, false)
      : FlashcardParser.parseWithLines(lines.join("\n"), options);
    let fallback: number | null = null;
    for (let i = 0; i < parsed.cards.length; i++) {
      const candidate = parsed.cards[i];
      if (!candidate.inline || candidate.front.trim() !== front) continue;
      const line = parsed.lines[i];
      if (candidate.breadcrumb === card.breadcrumb) return inlineHost(lines, line, options);
      fallback ??= line;
    }
    if (fallback !== null) return inlineHost(lines, fallback, options);
  }
  if (context.wholeText) return null;
  const segment = findFlashcardSegment(lines, {
    type: card.type,
    front: card.front,
    breadcrumb: card.breadcrumb,
    clozeOrder: card.clozeOrder ?? null,
  });
  if (!segment) return null;
  const first = lines[segment.start] ?? "";
  const kind: CardHostKind = HEADER_REGEX.test(first)
    ? "heading"
    : TABLE_ROW_REGEX.test(first.trim())
    ? "table-row"
    : "line";
  return { kind, ...segment };
}

function inlineHost(lines: string[], line: number, options: ParseOptions): CardHost {
  const split = options.inline ? splitInlineCard(lines[line], options.inline) : null;
  return { kind: "inline", start: line, end: line + 1, ...(split ? { split } : {}) };
}

/** A canvas's text nodes the extractor reads as notes: with spatial cards on, those joined by an edge are cards of their own. */
function standaloneNodes(content: string, spatialCards: boolean): CanvasTextNode[] {
  const canvas = CanvasParser.parseCanvas(content);
  const connected = new Set<string>();
  for (const edge of spatialCards ? canvas.edges : []) {
    connected.add(edge.fromNode);
    connected.add(edge.toNode);
  }
  return canvas.nodes.filter((node) => !connected.has(node.id));
}

/** Cards of each inline line, keyed by line (and node, for a canvas). */
function inlineCardsByLine(
  content: string,
  options: ParseOptions,
  canvas: boolean,
  spatialCards: boolean
): Map<string, ParsedFlashcard[]> {
  const out = new Map<string, ParsedFlashcard[]>();
  const add = (key: string, card: ParsedFlashcard): void => {
    const list = out.get(key);
    if (list) list.push(card);
    else out.set(key, [card]);
  };
  if (!options.inline) return out;
  if (canvas) {
    for (const node of standaloneNodes(content, spatialCards)) {
      const found = FlashcardParser.wholeTextInlineCards(node.text, options.inline, options.cloze === true, false);
      applyReverseTag(found.cards, options.reverseTag);
      found.cards.forEach((card, i) => add(`${node.id}:${found.lines[i]}`, card));
    }
    return out;
  }
  for (const section of FlashcardParser.inlineSections(content, options)) {
    section.cards.forEach((card, i) => add(String(section.lines[i]), card));
  }
  return out;
}

function withReverseCount(cards: readonly ParsedFlashcard[], noteReverses: boolean): number {
  let count = cards.length;
  for (const card of cards) {
    if ((noteReverses || card.bidirectional) && card.back && card.type !== "cloze") count++;
  }
  return count;
}

export interface InlineCardCount {
  /** Sections (canvas nodes) that give inline cards. */
  sections: number;
  /** Lines that are inline cards. */
  lines: number;
  /** Cards those lines make, reverses included. */
  cards: number;
  /** Cards the same sections give without inline cards. */
  headingCards: number;
}

/** What a note gives as inline cards under `options`, for the confirmation before a change. */
export function countInlineCards(
  content: string,
  options: ParseOptions,
  canvas = false,
  spatialCards = true
): InlineCardCount {
  if (!options.inline) return { sections: 0, lines: 0, cards: 0, headingCards: 0 };
  const noteReverses = !canvas && wantsReverseCards(content);
  const plain: ParseOptions = { ...options, inline: undefined };
  if (canvas) {
    let sections = 0;
    let lines = 0;
    let cards = 0;
    let headingCards = 0;
    for (const node of standaloneNodes(content, spatialCards)) {
      const found = FlashcardParser.wholeTextInlineCards(node.text, options.inline, options.cloze === true, false);
      applyReverseTag(found.cards, options.reverseTag);
      if (found.cards.length === 0) continue;
      sections++;
      lines += new Set(found.lines).size;
      cards += withReverseCount(found.cards, false);
      headingCards += FlashcardParser.parseFlashcardsFromContent(node.text, { ...plain, exam: false, baseTag: undefined }).length;
    }
    return { sections, lines, cards, headingCards };
  }
  const sections = FlashcardParser.inlineSections(content, options);
  const headingLines = new Set(sections.map((s) => s.headingLine));
  const without = FlashcardParser.parseWithLines(content, plain);
  const replaced = without.cards.filter((card, i) => headingLines.has(without.lines[i]) && !card.edgeId);
  return {
    sections: sections.length,
    lines: new Set(sections.flatMap((s) => s.lines)).size,
    cards: sections.reduce((sum, s) => sum + withReverseCount(s.cards, noteReverses), 0),
    headingCards: withReverseCount(replaced, noteReverses),
  };
}

function sameCards(a: readonly ParsedFlashcard[], b: readonly ParsedFlashcard[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((card, i) => {
    const other = b[i];
    return (
      card.front === other.front &&
      card.back === other.back &&
      card.type === other.type &&
      (card.bidirectional ?? false) === (other.bidirectional ?? false) &&
      card.clozeOrder === other.clozeOrder
    );
  });
}

/**
 * What a delimiter change does to one note: `stop` cards whose lines stop being
 * cards, and `start` lines that become cards.
 */
export function inlineDelimiterChange(
  content: string,
  before: ParseOptions,
  after: ParseOptions,
  canvas = false,
  spatialCards = true
): { stop: number; start: number } {
  const noteReverses = !canvas && wantsReverseCards(content);
  const old = inlineCardsByLine(content, before, canvas, spatialCards);
  const next = inlineCardsByLine(content, after, canvas, spatialCards);
  let stop = 0;
  let start = 0;
  for (const [line, cards] of old) {
    const now = next.get(line);
    if (!now || !sameCards(cards, now)) stop += withReverseCount(cards, noteReverses);
  }
  for (const [line, cards] of next) {
    const was = old.get(line);
    if (!was || !sameCards(was, cards)) start++;
  }
  return { stop, start };
}

/** What an edit form gives for one inline card. */
export interface InlineCardEdit {
  question: string;
  answer: string;
  notes: string;
  bidirectional: boolean;
}

export type InlineEditRefusal = "empty_question" | "empty_answer" | "question_newline" | "question_delimiter";

const TAG_IN_LINE = new RegExp(TAG_SOURCE, "gu");
const SR_COMMENT = /<!--SR:[^>]*-->/;
const BLOCK_ID = /[ \t]+(\^[A-Za-z0-9-]+)[ \t]*$/;

function joinedLine(edit: InlineCardEdit, delimiters: InlineDelimiters, spaced: boolean): string {
  const delimiter = edit.bidirectional ? delimiters.twoWay : delimiters.oneWay;
  const answer = edit.answer.trim().replace(/\r?\n/g, "<br>");
  return spaced ? `${edit.question.trim()} ${delimiter} ${answer}` : `${edit.question.trim()}${delimiter}${answer}`;
}

/** Why an edit can't be written as one inline line, or null when it can. */
export function validateInlineEdit(edit: InlineCardEdit, delimiters: InlineDelimiters): InlineEditRefusal | null {
  if (edit.question.trim() === "") return "empty_question";
  if (edit.answer.trim() === "") return "empty_answer";
  if (/[\r\n]/.test(edit.question)) return "question_newline";
  if (questionHasDelimiter(edit.question, delimiters)) return "question_delimiter";
  const split = splitInlineCard(joinedLine(edit, delimiters, false), delimiters);
  if (!split || split.rawFront !== edit.question.trim() || split.bidirectional !== edit.bidirectional) {
    return "question_delimiter";
  }
  return null;
}

/** The `t` token an edited inline line keeps: its ids follow the deletions, and its kind the direction. */
export function carryInlineToken(
  line: string,
  oldSides: [string, string],
  newSides: [string, string],
  bidirectional: boolean
): AnchorToken | null {
  const carried = carryRowToken(line, oldSides, newSides);
  if (!carried) return null;
  const decoded = decodeAnchorValue(carried.id);
  if (!decoded) return carried;
  if (decoded.kind === "a" && bidirectional) {
    const value = encodeAnchorValue("b", [decoded.ids[0], null]);
    return value ? { role: "t", id: value } : carried;
  }
  if (decoded.kind === "b" && !bidirectional) {
    const value = encodeAnchorValue("a", [decoded.ids[0]]);
    return value ? { role: "t", id: value } : carried;
  }
  return carried;
}

/**
 * One inline card line rebuilt from an edit: the original indentation, list marker,
 * spacing around the delimiter, tags, SR comment and block id kept; the token last.
 */
export function buildInlineLine(
  original: string,
  edit: InlineCardEdit,
  delimiters: InlineDelimiters,
  token: AnchorToken | null
): string {
  const split = splitInlineCard(original, delimiters);
  const indent = split?.indent ?? (/^[ \t]*/.exec(original)?.[0] ?? "");
  const marker = split?.marker ?? "";
  const spaced = split ? /\s$/.test(split.rawFront) && /^\s/.test(split.rawBack) : false;
  const masked = maskInlineSpans(original);
  const tags: string[] = [];
  for (let m = TAG_IN_LINE.exec(masked); m !== null; m = TAG_IN_LINE.exec(masked)) tags.push(`#${m[1]}`);
  TAG_IN_LINE.lastIndex = 0;
  const notes = edit.notes.trim().replace(/\s*\r?\n\s*/g, " ");
  const parts = [`${indent}${marker}${joinedLine(edit, delimiters, spaced)}`];
  if (notes) parts.push(`%%${notes}%%`);
  parts.push(...tags);
  const sr = SR_COMMENT.exec(original)?.[0];
  if (sr) parts.push(sr);
  if (token) parts.push(formatAnchorToken("t", token.id));
  const blockId = BLOCK_ID.exec(stripAnchorTokens(original))?.[1];
  if (blockId) parts.push(blockId);
  return parts.join(" ");
}
