import { inlineCodeSpans } from "./cloze-scanner";
import { fencedLines, findComments } from "./comments";
import { isAnchorCommentBody, stripAnchorTokens } from "./anchors";
import { TAG_SOURCE } from "./tag-syntax";

/** The one-way and two-way delimiters an inline card line is split on. */
export interface InlineDelimiters {
  oneWay: string;
  twoWay: string;
}

export const DEFAULT_INLINE_DELIMITERS: Readonly<InlineDelimiters> = { oneWay: "::", twoWay: ":::" };

/** The characters a delimiter may be made of. */
export const INLINE_DELIMITER_CHARS = ":;?@&+-/,.";

export type InlineDelimiterReason = "characters" | "url" | "same" | "overlap";

export interface InlineDelimiterIssue {
  field: "oneWay" | "twoWay";
  reason: InlineDelimiterReason;
}

/** The global parsing settings that carry the delimiters, as stored in `parsing`. */
export interface InlineDelimiterSettings {
  inlineDelimiter?: string;
  inlineReverseDelimiter?: string;
}

export function inlineDelimitersFrom(parsing: InlineDelimiterSettings | undefined): InlineDelimiters {
  const oneWay = parsing?.inlineDelimiter || DEFAULT_INLINE_DELIMITERS.oneWay;
  const twoWay = parsing?.inlineReverseDelimiter || DEFAULT_INLINE_DELIMITERS.twoWay;
  return validateInlineDelimiters(oneWay, twoWay) ? { ...DEFAULT_INLINE_DELIMITERS } : { oneWay, twoWay };
}

function delimiterCharsIssue(value: string): InlineDelimiterReason | null {
  if (value.length < 2 || value.length > 4) return "characters";
  for (const ch of value) if (!INLINE_DELIMITER_CHARS.includes(ch)) return "characters";
  if (value.includes("//") || value.includes(":/")) return "url";
  return null;
}

/** The first rule a pair of delimiters breaks, or null when both are usable. */
export function validateInlineDelimiters(oneWay: string, twoWay: string): InlineDelimiterIssue | null {
  const one = delimiterCharsIssue(oneWay);
  if (one) return { field: "oneWay", reason: one };
  const two = delimiterCharsIssue(twoWay);
  if (two) return { field: "twoWay", reason: two };
  if (oneWay === twoWay) return { field: "twoWay", reason: "same" };
  const [shorter, longer] = oneWay.length < twoWay.length ? [oneWay, twoWay] : [twoWay, oneWay];
  if (longer.includes(shorter) && !longer.startsWith(shorter)) {
    return { field: shorter === oneWay ? "twoWay" : "oneWay", reason: "overlap" };
  }
  return null;
}

type SpanKind = "code" | "comment" | "html" | "math" | "highlight" | "link" | "dataview";

interface InertSpan {
  start: number;
  end: number;
  kind: SpanKind;
}

const MASK = "\u0000";

// Applied in order, each to the line as masked so far, so a later kind never matches inside an earlier one.
const SPAN_PATTERNS: ReadonlyArray<[SpanKind, RegExp]> = [
  ["comment", /%%(?:(?!%%).)*%%/g],
  ["html", /<!--(?:(?!-->).)*-->/g],
  ["math", /\$\$(?:(?!\$\$).)+\$\$|\$[^$\n]+\$/g],
  ["highlight", /==(?:(?!==).)+==/g],
  ["link", /!?\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)/g],
  ["dataview", /\[[^[\]\n]*::[^[\]\n]*\]|\([^()\n]*::[^()\n]*\)/g],
];

function inertSpans(line: string): { masked: string; spans: InertSpan[] } {
  const spans: InertSpan[] = inlineCodeSpans(line).map(([start, end]) => ({ start, end, kind: "code" }));
  let masked = maskRanges(line, spans);
  for (const [kind, pattern] of SPAN_PATTERNS) {
    const found: InertSpan[] = [];
    const regex = new RegExp(pattern.source, "g");
    for (let m = regex.exec(masked); m !== null; m = regex.exec(masked)) {
      if (m[0].length === 0) {
        regex.lastIndex++;
        continue;
      }
      found.push({ start: m.index, end: m.index + m[0].length, kind });
    }
    masked = maskRanges(masked, found);
    spans.push(...found);
  }
  return { masked, spans };
}

function maskRanges(text: string, ranges: ReadonlyArray<{ start: number; end: number }>): string {
  if (ranges.length === 0) return text;
  const chars = text.split("");
  for (const { start, end } of ranges) for (let i = start; i < end; i++) chars[i] = MASK;
  return chars.join("");
}

/** The line with code, math, highlights, comments, links and Dataview brackets blanked out, length kept. */
export function maskInlineSpans(line: string): string {
  return inertSpans(line).masked;
}

/** One inline card line, split. `front` and `back` are what the card shows. */
export interface InlineCardSplit {
  indent: string;
  marker: string;
  front: string;
  back: string;
  bidirectional: boolean;
  notes: string;
  tags: string[];
  delimiter: string;
  /** The question as written: list marker removed, tags, comments and tokens kept. */
  rawFront: string;
  /** The answer as written, tags, comments and tokens kept. */
  rawBack: string;
}

const LEAD_REGEX = /^([ \t]*)((?:[-*+]|\d+[.)])[ \t]+)?/;
const TASK_REGEX = /^\[.\][ \t]/;
const HEADING_REGEX = /^#{1,6}\s/;
const TABLE_ROW_REGEX = /^\|.*\|$/;
const SR_COMMENT_REGEX = /<!--SR:[^>]*-->/g;
const BLOCK_REF_REGEX = /[ \t]+\^[A-Za-z0-9-]+[ \t]*$/;
const BR_REGEX = /<br\s*\/?>/gi;

/** Where the leftmost delimiter starts, outside masked spans; the two-way one is tried first. */
function findDelimiter(
  masked: string,
  from: number,
  delimiters: InlineDelimiters
): { start: number; delimiter: string; twoWay: boolean } | null {
  const order: Array<[string, boolean]> = [
    [delimiters.twoWay, true],
    [delimiters.oneWay, false],
  ];
  for (let p = from; p < masked.length; p++) {
    for (const [delimiter, twoWay] of order) {
      if (!masked.startsWith(delimiter, p)) continue;
      if (masked[p - 1] === delimiter[0]) continue;
      if (masked[p + delimiter.length] === delimiter[delimiter.length - 1]) continue;
      return { start: p, delimiter, twoWay };
    }
  }
  return null;
}

/** One side of the line, cleaned: comments become notes, tags are collected, tokens dropped. */
function cleanSide(
  text: string,
  masked: string,
  spans: InertSpan[],
  offset: number,
  notes: string[],
  tags: string[],
  isBack: boolean
): string {
  const remove: Array<{ start: number; end: number }> = [];
  for (const span of spans) {
    const start = span.start - offset;
    const end = span.end - offset;
    if (start < 0 || end > text.length) continue;
    if (span.kind === "comment") {
      const inner = text.slice(start + 2, end - 2).trim();
      if (inner && !isAnchorCommentBody(inner)) notes.push(inner);
      remove.push({ start, end });
    } else if (span.kind === "html" && isBack && /^<!--SR:/.test(text.slice(start, end))) {
      remove.push({ start, end });
    }
  }
  const tagRegex = new RegExp(TAG_SOURCE, "gu");
  for (let m = tagRegex.exec(masked); m !== null; m = tagRegex.exec(masked)) {
    tags.push(m[1]);
    remove.push({ start: m.index, end: m.index + m[0].length });
  }
  let out = "";
  let at = 0;
  for (const range of remove.sort((a, b) => a.start - b.start)) {
    if (range.start < at) continue;
    out += text.slice(at, range.start).replace(/[ \t]+$/, range.end < text.length ? " " : "");
    at = range.end;
  }
  out += text.slice(at);
  out = stripAnchorTokens(out);
  if (isBack) out = out.replace(SR_COMMENT_REGEX, "").replace(BLOCK_REF_REGEX, "");
  return out.replace(/[ \t]{2,}/g, " ").trim();
}

/** Split a line into an inline card, or null when it is not one. */
export function splitInlineCard(line: string, delimiters: InlineDelimiters): InlineCardSplit | null {
  const trimmed = line.trim();
  if (trimmed === "" || HEADING_REGEX.test(trimmed) || trimmed.startsWith(">")) return null;
  if (TABLE_ROW_REGEX.test(trimmed)) return null;
  const lead = LEAD_REGEX.exec(line);
  const indent = lead?.[1] ?? "";
  const marker = lead?.[2] ?? "";
  const contentStart = indent.length + marker.length;
  if (marker && TASK_REGEX.test(line.slice(contentStart))) return null;

  const { masked, spans } = inertSpans(line);
  const hit = findDelimiter(masked, contentStart, delimiters);
  if (!hit) return null;

  const rawFront = line.slice(contentStart, hit.start);
  const backStart = hit.start + hit.delimiter.length;
  const rawBack = line.slice(backStart);
  const notes: string[] = [];
  const tags: string[] = [];
  const front = cleanSide(rawFront, masked.slice(contentStart, hit.start), spans, contentStart, notes, tags, false);
  const back = cleanSide(rawBack, masked.slice(backStart), spans, backStart, notes, tags, true).replace(BR_REGEX, "\n");
  if (front === "" || back.trim() === "") return null;

  return {
    indent,
    marker,
    front,
    back,
    bidirectional: hit.twoWay,
    notes: notes.join("\n\n"),
    tags: Array.from(new Set(tags.map((t) => t.toLowerCase()))),
    delimiter: hit.delimiter,
    rawFront,
    rawBack,
  };
}

/** True when the question would split on a delimiter if written into a line. */
export function questionHasDelimiter(question: string, delimiters: InlineDelimiters): boolean {
  const masked = maskInlineSpans(question);
  return masked.includes(delimiters.oneWay) || masked.includes(delimiters.twoWay);
}

/** Which lines may hold an inline card: not frontmatter, code, display math, block comments, quotes, tasks. */
export function inlineScanLines(
  lines: readonly string[],
  options: { frontmatter?: boolean } = {}
): boolean[] {
  const scan = lines.map(() => true);
  const fenced = fencedLines(lines);

  if (options.frontmatter && lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") {
        for (let k = 0; k <= i; k++) scan[k] = false;
        break;
      }
    }
  }

  const text = lines.join("\n");
  const starts = [0];
  for (let i = 0; i < lines.length - 1; i++) starts.push(starts[i] + lines[i].length + 1);
  const lineOf = (offset: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  const blockRanges: Array<{ start: number; end: number }> = findComments(text);
  const html = /<!--[\s\S]*?-->/g;
  for (let m = html.exec(text); m !== null; m = html.exec(text)) {
    if (!fenced[lineOf(m.index)]) blockRanges.push({ start: m.index, end: m.index + m[0].length });
  }
  for (const range of blockRanges) {
    const first = lineOf(range.start);
    const last = lineOf(Math.max(range.start, range.end - 1));
    if (first === last) continue;
    for (let k = first; k <= last; k++) scan[k] = false;
  }

  let inMath = false;
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) {
      scan[i] = false;
      continue;
    }
    const trimmed = lines[i].trim();
    if (inMath || trimmed.startsWith("$$")) {
      scan[i] = false;
      const closesOnLine = trimmed.startsWith("$$") && trimmed.length > 4 && trimmed.endsWith("$$");
      if (inMath ? trimmed.includes("$$") : !closesOnLine) inMath = !inMath;
      continue;
    }
    if (HEADING_REGEX.test(trimmed) || trimmed.startsWith(">") || TABLE_ROW_REGEX.test(trimmed)) {
      scan[i] = false;
      continue;
    }
    const lead = LEAD_REGEX.exec(lines[i]);
    if (lead?.[2] && TASK_REGEX.test(lines[i].slice(lead[0].length))) scan[i] = false;
  }
  return scan;
}

/** The inline cards among `lines`, by line index. */
export function inlineCardLines(
  lines: readonly string[],
  delimiters: InlineDelimiters,
  options: { frontmatter?: boolean } = {}
): Map<number, InlineCardSplit> {
  const found = new Map<number, InlineCardSplit>();
  const scan = inlineScanLines(lines, options);
  for (let i = 0; i < lines.length; i++) {
    if (!scan[i]) continue;
    const split = splitInlineCard(lines[i], delimiters);
    if (split) found.set(i, split);
  }
  return found;
}
