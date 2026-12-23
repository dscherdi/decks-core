import { labelledText } from "./check-reply";
import type { CardVerdict } from "./critique-prompt";
import type { GeneratedCard, GenerationForm } from "./generation-prompt";
import { checkGeneratedMcq } from "./mcq";
import { pageMarker, type PageText } from "../pdf/pdf";

/** A finished card to compare with the page it came from. */
export interface CheckedCard {
  id: string;
  card: GeneratedCard;
  /** What it was made as. */
  form: GenerationForm;
}

/** A card that may not match its page: what is wrong, and the corrected text where one came back. */
export interface CardFinding {
  id: string;
  wrong: string;
  front?: string;
  back?: string;
  /** The words of the source that show it, between ==marks== and with the text around them. */
  excerpt?: string;
}

/** What cards are compared with: pages, which the cards name, or one text without any. */
export type CheckSource = { pages: readonly PageText[] } | { text: string };

/** Cards and the part of the source they are from, sent in one request. */
export interface CheckBatch {
  cards: CheckedCard[];
  source: string;
}

const BATCH_CARDS = 24;
const BATCH_SOURCE_CHARS = 60_000;
/** The backend refuses more than this and a margin. */
const MAX_SOURCE_CHARS = 100_000;

/** Text shown on either side of the quoted words. */
const AROUND_CHARS = 140;

const LABELS = ["WRONG", "QUOTE", "FRONT", "BACK"] as const;

function readBlock(lines: readonly string[]): Omit<CardFinding, "id"> | null {
  const text = labelledText(lines, LABELS);
  if (!text.WRONG) return null;
  return {
    wrong: text.WRONG,
    ...(text.FRONT ? { front: text.FRONT } : {}),
    ...(text.BACK ? { back: text.BACK } : {}),
    ...(text.QUOTE ? { excerpt: text.QUOTE } : {}),
  };
}

/** Text without what a copied quote may write differently: spaces, letter case and maths delimiters. */
function bare(text: string): { chars: string; at: number[] } {
  let chars = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && /[()[\]]/.test(text[i + 1] ?? "")) i++;
    else if (!/[\s$]/.test(text[i])) {
      // One character per position, also for letters whose lower case is longer.
      chars += text[i].toLowerCase()[0];
      at.push(i);
    }
  }
  return { chars, at };
}

/** A sentence's pieces that a cut must not go through: a formula, or a word with the space after it. */
const PIECE_RE = /(?:\$\$[\s\S]*?\$\$|\$[^$\n]+\$)\S*\s*|\S+\s*|\s+/g;
const ENDS_SENTENCE_RE = /[.!?。！？]["”»)]*\s*$/;

/** The quoted words marked inside the text they come from; undefined when the source does not hold them. */
export function markedExcerpt(source: string, quote: string): string | undefined {
  const words = bare(quote.trim().replace(/^["“„«']+|["”“»']+$/g, "")).chars;
  if (words.length < 3) return undefined;
  const text = source.replace(/==/g, "").replace(/^\[p\. \d+\]$/gm, "\n");
  const { chars, at } = bare(text);
  const found = chars.indexOf(words);
  if (found < 0) return undefined;
  const from = at[found];
  const to = at[found + words.length - 1] + 1;
  const pieces = [...text.matchAll(PIECE_RE)].map((m) => ({ text: m[0], from: m.index, to: m.index + m[0].length }));
  const first = pieces.findIndex((p) => p.to > from);
  const last = pieces.findIndex((p) => p.to >= to);
  if (first < 0 || last < first) return undefined;
  const atBreak = (piece: string): boolean => /\n\s*\n/.test(piece);
  let start = first;
  let size = 0;
  while (start > 0 && !ENDS_SENTENCE_RE.test(pieces[start - 1].text) && !atBreak(pieces[start - 1].text)) {
    size += pieces[start - 1].text.length;
    if (size > AROUND_CHARS) break;
    start -= 1;
  }
  let end = last;
  size = 0;
  while (end < pieces.length - 1 && !ENDS_SENTENCE_RE.test(pieces[end].text) && !atBreak(pieces[end].text)) {
    size += pieces[end + 1].text.length;
    if (size > AROUND_CHARS) break;
    end += 1;
  }
  const join = (a: number, b: number): string => pieces.slice(a, b).map((p) => p.text).join("").replace(/\s+/g, " ");
  const cutBefore = start > 0 && !ENDS_SENTENCE_RE.test(pieces[start - 1].text) && !atBreak(pieces[start - 1].text);
  const cutAfter = end < pieces.length - 1 && !ENDS_SENTENCE_RE.test(pieces[end].text) && !atBreak(pieces[end].text);
  const marked = join(first, last + 1);
  const gap = /\s$/.test(marked) ? " " : "";
  return `${cutBefore ? "… " : ""}${join(start, first)}==${marked.trim()}==${gap}${join(last + 1, end + 1).trimEnd()}${cutAfter ? " …" : ""}`.trim();
}

/** Cards with a page, batched with their pages and one either side; cards without one are left out. */
export function checkBatches(cards: readonly CheckedCard[], pages: readonly PageText[]): CheckBatch[] {
  const texts = new Map(pages.map((p) => [p.page, p.text]));
  const placed = cards
    .flatMap((c) => (c.card.page !== undefined && texts.has(c.card.page) ? [{ c, page: c.card.page }] : []))
    .sort((a, b) => a.page - b.page);
  const sourceOf = (from: number, to: number): string =>
    pages
      .filter((p) => p.page >= from - 1 && p.page <= to + 1)
      .map((p) => `${pageMarker(p.page)}\n${p.text}`)
      .join("\n\n");
  const out: CheckBatch[] = [];
  let batch: CheckedCard[] = [];
  let from = 0;
  let to = 0;
  const close = (): void => {
    if (batch.length > 0) out.push({ cards: batch, source: sourceOf(from, to).slice(0, MAX_SOURCE_CHARS) });
    batch = [];
  };
  for (const { c, page } of placed) {
    if (batch.length === 0) from = page;
    else if (batch.length >= BATCH_CARDS || (page !== to && sourceOf(from, page).length > BATCH_SOURCE_CHARS)) {
      close();
      from = page;
    }
    batch.push(c);
    to = page;
  }
  close();
  return out;
}

/** Cards from a source without pages, each batch with all of it. Text past the limit is cut. */
export function checkBatchesOver(cards: readonly CheckedCard[], text: string): CheckBatch[] {
  const source = text.trim().slice(0, MAX_SOURCE_CHARS);
  if (!source) return [];
  const out: CheckBatch[] = [];
  for (let i = 0; i < cards.length; i += BATCH_CARDS) out.push({ cards: cards.slice(i, i + BATCH_CARDS), source });
  return out;
}

/** Every card in some batch: with its part of the source where it has one, and without any otherwise. */
export function checkBatchesFor(cards: readonly CheckedCard[], source: CheckSource | null): CheckBatch[] {
  const sourced = !source ? [] : "text" in source ? checkBatchesOver(cards, source.text) : checkBatches(cards, source.pages);
  const placed = new Set(sourced.flatMap((b) => b.cards));
  const rest = cards.filter((c) => !placed.has(c));
  const alone: CheckBatch[] = [];
  for (let i = 0; i < rest.length; i += BATCH_CARDS) alone.push({ cards: rest.slice(i, i + BATCH_CARDS), source: "" });
  return [...sourced, ...alone];
}

/** A stored remark whose quote is shown inside the text it is from, and left out when the source does not hold it. */
export function withExcerpt(fix: string, source: string): string {
  const said = readBlock(fix.split("\n"));
  if (!said?.excerpt) return fix;
  const excerpt = markedExcerpt(source, said.excerpt);
  return [
    `WRONG: ${said.wrong}`,
    ...(excerpt ? [`QUOTE: ${excerpt}`] : []),
    ...(said.front ? [`FRONT: ${said.front}`] : []),
    ...(said.back ? [`BACK: ${said.back}`] : []),
  ].join("\n");
}

/** What the check said about a card, read back from its verdict; null when it said nothing. */
export function findingOf(verdict: Pick<CardVerdict, "codes" | "fix"> | null | undefined): Omit<CardFinding, "id"> | null {
  return verdict?.codes.includes("wrong_fact") ? readBlock(verdict.fix.split("\n")) : null;
}

/** Whether a card waits for a decision: it may be wrong, and nobody has kept, changed or skipped it. */
export function mayBeWrong(verdict: Pick<CardVerdict, "verdict" | "codes"> | null | undefined): boolean {
  return verdict?.verdict === "flagged" && verdict.codes.includes("wrong_fact");
}

/** The card with the suggested text, or null when there is none or it would not work as this kind of card. */
export function suggestedCard(card: GeneratedCard, finding: Pick<CardFinding, "front" | "back">, form: GenerationForm): GeneratedCard | null {
  if (!finding.front && !finding.back) return null;
  const next = { ...card, front: finding.front ?? card.front, back: finding.back ?? card.back };
  return form !== "basic" && !checkGeneratedMcq(next).valid ? null : next;
}
