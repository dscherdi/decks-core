/** A run of answer text, or a bracketed citation such as "[p. 30, p. 31]" or "[card 12]". */
export type CitationPart = { text: string } | { pages: number[] } | { cards: number[] };

/** The same, with the bracket as written, for callers that put text back together. */
export type CitationSpan = { text: string } | { pages: number[]; raw: string } | { cards: number[]; raw: string };

const RANGE = String.raw`\d+(?:\s*[–-]\s*\d+)?`;
const REF = String.raw`(?:(?:pp?\.|cards?)\s*)?${RANGE}`;
const CITATION_RE = new RegExp(
  String.raw`\[((?:pp?\.|cards?)\s*${RANGE}(?:\s*(?:[,;]\s*and\b|[,;]|\band\b)\s*${REF})*)\]`,
  "gi",
);
/** A longer span names its two ends only. */
const MAX_CARD_SPAN = 6;

function add(list: number[], n: number): void {
  if (Number.isInteger(n) && n > 0 && !list.includes(n)) list.push(n);
}

/** The pages and cards a citation names, in order and once each; a page range names its first page. */
function cited(inner: string): { pages: number[]; cards: number[] } {
  const pages: number[] = [];
  const cards: number[] = [];
  let card = false;
  for (const ref of inner.split(/[,;]|\band\b/i)) {
    if (/card/i.test(ref)) card = true;
    else if (/p\./i.test(ref)) card = false;
    const [first, last] = (ref.match(/\d+/g) ?? []).map(Number);
    if (first === undefined) continue;
    if (!card) add(pages, first);
    else if (last === undefined || last <= first) add(cards, first);
    else if (last - first >= MAX_CARD_SPAN) [first, last].forEach((n) => add(cards, n));
    else for (let n = first; n <= last; n++) add(cards, n);
  }
  return { pages, cards };
}

/** Splits text at its citations, keeping each bracket as written. */
export function splitCitations(text: string): CitationSpan[] {
  const parts: CitationSpan[] = [];
  let last = 0;
  for (const match of text.matchAll(CITATION_RE)) {
    const { pages, cards } = cited(match[1]);
    if (pages.length === 0 && cards.length === 0) continue;
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    if (pages.length > 0) parts.push({ pages, raw: cards.length > 0 ? `[${pages.map((p) => `p. ${p}`).join(", ")}]` : match[0] });
    if (cards.length > 0) parts.push({ cards, raw: match[0] });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/** Splits text at its citations, so each one can be drawn as links to its pages or cards. */
export function splitPageCitations(text: string): CitationPart[] {
  return splitCitations(text).map((part) => {
    if ("text" in part) return part;
    return "pages" in part ? { pages: part.pages } : { cards: part.cards };
  });
}

const LOOSE_CARDS = String.raw`cards\s+${RANGE}(?:\s*(?:,\s*and\b|,|\band\b)\s*${RANGE})*|card\s+${RANGE}`;
const LOOSE_CARDS_RE = new RegExp(String.raw`\(\s*(${LOOSE_CARDS})\s*\)|\b(${LOOSE_CARDS})`, "gi");

/** Cards named without brackets, "(card 7)" or "cards 3 and 4", written as citations like the others. */
export function bracketCards(text: string): string {
  return splitCitations(text)
    .map((part) => {
      if ("raw" in part) return part.raw;
      return part.text.replace(LOOSE_CARDS_RE, (_, inner?: string, bare?: string) => `[${inner ?? bare ?? ""}]`);
    })
    .join("");
}

/** Every card an answer cites, in order and once each. */
export function citedCardNumbers(text: string): number[] {
  const out: number[] = [];
  for (const part of splitCitations(text)) if ("cards" in part) for (const n of part.cards) add(out, n);
  return out;
}
