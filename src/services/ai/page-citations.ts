/** A run of answer text: plain text, or a bracketed page citation such as "[p. 30, p. 31]". */
export type CitationPart = { text: string } | { pages: number[] };

const PAGE_REF = String.raw`(?:pp?\.\s*)?\d+(?:\s*[–-]\s*\d+)?`;
const CITATION_RE = new RegExp(String.raw`\[(pp?\.\s*\d+(?:\s*[–-]\s*\d+)?(?:\s*[,;]\s*${PAGE_REF})*)\]`, "g");

/** The pages a citation names, in order and once each; a range names its first page. */
function citedPages(inner: string): number[] {
  const pages: number[] = [];
  for (const ref of inner.split(/[,;]/)) {
    const page = Number(/\d+/.exec(ref)?.[0]);
    if (Number.isInteger(page) && page > 0 && !pages.includes(page)) pages.push(page);
  }
  return pages;
}

/** Splits text at its page citations, so each one can be drawn as links to its pages. */
export function splitPageCitations(text: string): CitationPart[] {
  const parts: CitationPart[] = [];
  let last = 0;
  for (const match of text.matchAll(CITATION_RE)) {
    const pages = citedPages(match[1]);
    if (pages.length === 0) continue;
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    parts.push({ pages });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
