import type { CardVerdict } from "./critique-prompt";
import type { GeneratedCard, GenerationForm } from "./generation-prompt";
import { repairCardFormat } from "./format-check";
import { checkGeneratedMcq } from "./mcq";
import { pageMarker, type PageText } from "../pdf/pdf";

/** A finished card to compare with the page it came from. */
export interface CheckedCard {
  id: string;
  card: GeneratedCard;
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

/** Cards and the part of the source they are compared with, sent in one request. */
export interface CheckBatch {
  cards: CheckedCard[];
  source: string;
}

const BATCH_CARDS = 24;
const BATCH_SOURCE_CHARS = 60_000;
/** The backend refuses more than this and a margin. */
const MAX_SOURCE_CHARS = 100_000;

const HEAD_RE = /^\s*#(\d+)\b[^\n]*$/;
const LABEL_RE = /^\s*(WRONG|QUOTE|FRONT|BACK)\s*:\s?(.*)$/;
/** Text shown on either side of the quoted words. */
const AROUND_CHARS = 140;

type Label = "WRONG" | "QUOTE" | "FRONT" | "BACK";

function readBlock(lines: readonly string[]): Omit<CardFinding, "id"> | null {
  const text: Record<Label, string[]> = { WRONG: [], QUOTE: [], FRONT: [], BACK: [] };
  let at: Label | null = null;
  for (const line of lines) {
    const m = LABEL_RE.exec(line);
    if (m) {
      at = m[1] as Label;
      text[at] = [m[2]];
    } else if (at) text[at].push(line);
  }
  const of = (label: Label): string => text[label].join("\n").trim();
  if (!of("WRONG")) return null;
  return {
    wrong: of("WRONG"),
    ...(of("FRONT") ? { front: of("FRONT") } : {}),
    ...(of("BACK") ? { back: of("BACK") } : {}),
    ...(of("QUOTE") ? { excerpt: of("QUOTE") } : {}),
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

/** The findings in a reply that numbers cards from 1. Anything unreadable is left out, as is a quote the source does not hold. */
export function parseCardCheck(reply: string, { cards, source }: CheckBatch): CardFinding[] {
  const blocks: Array<{ n: number; lines: string[] }> = [];
  for (const line of reply.split("\n")) {
    const head = HEAD_RE.exec(line);
    if (head) blocks.push({ n: Number(head[1]), lines: [] });
    else blocks[blocks.length - 1]?.lines.push(line);
  }
  const found = new Map<string, CardFinding>();
  for (const { n, lines } of blocks) {
    const asked = cards[n - 1];
    const read = asked ? readBlock(lines) : null;
    if (!asked || !read || found.has(asked.id)) continue;
    const { front, back } = asked.card;
    const fixed = repairCardFormat({ front: read.front ?? "", back: read.back ?? "", notes: read.wrong });
    const newFront = fixed.front && fixed.front !== front.trim() ? fixed.front : undefined;
    const newBack = fixed.back && fixed.back !== back.trim() ? fixed.back : undefined;
    const excerpt = read.excerpt ? markedExcerpt(source, read.excerpt) : undefined;
    found.set(asked.id, {
      id: asked.id,
      wrong: fixed.notes,
      ...(newFront ? { front: newFront } : {}),
      ...(newBack ? { back: newBack } : {}),
      ...(excerpt ? { excerpt } : {}),
    });
  }
  return [...found.values()];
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

/** A finding as the verdict a staged card stores: its own code, and the reply's text as the fix. */
export function findingVerdict(finding: CardFinding): CardVerdict {
  const fix = [
    `WRONG: ${finding.wrong}`,
    ...(finding.excerpt ? [`QUOTE: ${finding.excerpt}`] : []),
    ...(finding.front ? [`FRONT: ${finding.front}`] : []),
    ...(finding.back ? [`BACK: ${finding.back}`] : []),
  ].join("\n");
  return { id: finding.id, verdict: "flagged", codes: ["wrong_fact"], fix };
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
export function suggestedCard(card: GeneratedCard, finding: Omit<CardFinding, "id">, form: GenerationForm): GeneratedCard | null {
  if (!finding.front && !finding.back) return null;
  const next = { ...card, front: finding.front ?? card.front, back: finding.back ?? card.back };
  return form !== "basic" && !checkGeneratedMcq(next).valid ? null : next;
}

/** Two passes judge a card, in either order: a possible mistake stays first, with its own text. */
export function joinVerdicts(current: CardVerdict | undefined, next: CardVerdict): CardVerdict {
  if (!current || current.id !== next.id) return next;
  const nextWrong = mayBeWrong(next);
  if (!nextWrong && !mayBeWrong(current)) return next;
  const wrong = nextWrong ? next : current;
  const codes = [...new Set([...wrong.codes, ...current.codes, ...next.codes])];
  return { ...wrong, codes: ["wrong_fact", ...codes.filter((c) => c !== "wrong_fact")] };
}
