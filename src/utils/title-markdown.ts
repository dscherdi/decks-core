import { maskCode, scanMath } from "../services/ai/format-check";

const SEPARATOR = " > ";
const LINE_BREAK = /<br\s*\/?>|\s+/gi;
const WIKI = /(!?)\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g;
const LINK = /!?\[([^\]]*)\]\([^)]*\)/g;
/** What would open a list, quote, heading, rule or fence at the start of a line. */
const BLOCK_START = /^(?:(\d{1,9})(?=[.)](?:\s|$))|(?=(?:[-+*]|#{1,6})(?:\s|$)|>|[-*_](?:\s*[-*_]){2,}$|~~~))/;

/** The text with code and formulas blanked out, length kept. */
function maskInert(text: string): string {
  let masked = maskCode(text);
  for (const { start, end } of scanMath(text)) {
    masked = masked.slice(0, start) + " ".repeat(end - start) + masked.slice(end);
  }
  return masked;
}

/** Replaces the matches that start outside code and formulas. */
function replaceOutside(text: string, pattern: RegExp, words: (match: RegExpMatchArray) => string): string {
  const masked = maskInert(text);
  let out = "";
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (masked[at] !== text[at]) continue;
    out += text.slice(from, at) + words(match);
    from = at + match[0].length;
  }
  return out + text.slice(from);
}

/** A card's heading path as its headings, outermost first. A ` > ` inside code or a formula belongs to its heading. */
export function splitBreadcrumb(breadcrumb: string): string[] {
  const masked = maskInert(breadcrumb);
  const parts: string[] = [];
  let from = 0;
  for (let at = masked.indexOf(SEPARATOR); at !== -1; at = masked.indexOf(SEPARATOR, from)) {
    parts.push(breadcrumb.slice(from, at));
    from = at + SEPARATOR.length;
  }
  parts.push(breadcrumb.slice(from));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/**
 * A heading or card front as Markdown for a one-line title: links keep their words, pictures their
 * file name, and "1. Basics" stays text instead of becoming a list.
 */
export function titleMarkdown(text: string): string {
  const line = text.replace(LINE_BREAK, " ").trim();
  const unlinked = replaceOutside(line, WIKI, ([, embed, target, alias]) =>
    (embed ? target.slice(target.lastIndexOf("/") + 1) : (alias ?? target)).trim(),
  );
  return replaceOutside(unlinked, LINK, ([, words]) => words).replace(BLOCK_START, "$1\\");
}
