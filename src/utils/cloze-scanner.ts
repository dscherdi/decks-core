// Which `==x==` runs are cloze deletions, and in what order. Parser, stamper and
// writers all count through here, so a deletion's index means the same to each.

const CLOZE_SOURCE = "==((?:(?!==).)+)==";
/** Inline code runs, matched by their own backtick fence so `` ` `` nests. */
const INLINE_CODE_SOURCE = "(`+)(?:(?!\\1)[\\s\\S])*?\\1";
/** A line opening a fence, which a list marker may precede. */
const FENCE_OPEN = /^(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^(`{3,}|~{3,})$/;
const QUOTE_MARKS = /^(?:[ \t]*>)*/;
/** Admonition blocks are fenced, but their text is shown as markdown, highlights included. */
const MARKDOWN_FENCE = /^\s*ad-/i;
/** Fences drawn as something else than their text, so nothing in them can be blanked. */
const DRAWN_FENCE = /^\s*(?:mermaid|decks-)/i;
/** What stands right before a comparison's `==`, never before a deletion in code. */
const OPERAND_END = /[\p{L}\p{N}_)\]}!]/u;
const WORD = /[\p{L}\p{N}_]/u;
const QUOTES = "\"'`";

/** A deletion within one line. */
export interface LineDeletion {
  /** The deleted text, without its `==` markers. */
  text: string;
  /** Offset of the opening `==` within its line. */
  start: number;
  /** Offset just past the closing `==` within its line. */
  end: number;
}

export interface ClozeDeletion extends LineDeletion {
  /** Position among all deletions in the scanned source. */
  order: number;
  /** Position by the count ids and keys were first made with, where every `==x==` in a code block was one. */
  keyOrder: number;
  /** Line of the source the deletion sits on. */
  lineIndex: number;
  /** Position among the deletions on its own line. */
  indexInLine: number;
  /** In a code block, which renders no `<mark>`. */
  inCode: boolean;
}

interface OpenFence {
  mark: string;
  quotes: number;
  markdown: boolean;
  drawn: boolean;
}

/** `code` is a line of code as shown; `fence` a fence itself, or a line of a block that is drawn. */
type LineKind = "text" | "fence" | "code";

/** Stricter than `fencedLines`: a one-line ```` ```x``` ```` opens nothing, so deletions after it still count. */
function lineKinds(lines: readonly string[]): LineKind[] {
  const open: OpenFence[] = [];
  return lines.map((line) => {
    const prefix = QUOTE_MARKS.exec(line)?.[0] ?? "";
    const quotes = prefix.split(">").length - 1;
    // A quote's fence ends with the quote.
    while (open.length > 0 && quotes < open[open.length - 1].quotes) open.pop();
    const text = line.slice(prefix.length).trim();
    const current = open[open.length - 1];
    if (current) {
      const close = quotes === current.quotes ? FENCE_CLOSE.exec(text) : null;
      if (close && close[1][0] === current.mark[0] && close[1].length >= current.mark.length) {
        open.pop();
        return "fence";
      }
      if (!current.markdown) return current.drawn ? "fence" : "code";
    }
    const fence = FENCE_OPEN.exec(text);
    if (!fence || (fence[1][0] === "`" && fence[2].includes("`"))) return "text";
    open.push({ mark: fence[1], quotes, markdown: MARKDOWN_FENCE.test(fence[2]), drawn: DRAWN_FENCE.test(fence[2]) });
    return "fence";
  });
}

/** Which lines a renderer shows as fenced code, fences included. */
export function codeBlockLines(lines: readonly string[]): boolean[] {
  return lineKinds(lines).map((kind) => kind !== "text");
}

/** Half-open [from, to) ranges of the inline code spans on one line. */
export function inlineCodeSpans(line: string): [number, number][] {
  const spans: [number, number][] = [];
  const regex = new RegExp(INLINE_CODE_SOURCE, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

/** Deletions on one line of prose, outside code spans. A line of a longer text goes through `scanDeletionsByLine`. */
export function scanLineDeletions(line: string): LineDeletion[] {
  const out: LineDeletion[] = [];
  if (!line.includes("==")) return out;
  const spans = inlineCodeSpans(line);
  const regex = new RegExp(CLOZE_SOURCE, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    const { index } = match;
    if (spans.some(([from, to]) => index >= from && index < to)) continue;
    out.push({ text: match[1], start: index, end: index + match[0].length });
  }
  return out;
}

/** Whether the `==` at `at` can open a deletion in code: tight against its text, and after no operand. */
function opensInCode(line: string, at: number): boolean {
  if (!/\S/.test(line.charAt(at + 2))) return false;
  const before = line.charAt(at - 1);
  if (before === "" || !QUOTES.includes(before)) return !OPERAND_END.test(before);
  // After a closing quote it compares a string; after an opening one it starts inside it.
  return line.slice(0, at).split(before).length % 2 === 0;
}

function closesInCode(line: string, at: number): boolean {
  return /\S/.test(line.charAt(at - 1)) && !WORD.test(line.charAt(at + 2));
}

/** Deletions on one line of a code block, told apart from comparisons by how the `==` are written. */
function scanCodeLine(line: string): LineDeletion[] {
  const out: LineDeletion[] = [];
  if (!line.includes("==")) return out;
  const markers = [...line.matchAll(/=+/g)].filter(([run]) => run.length === 2).map((run) => run.index);
  let end = 0;
  markers.forEach((start, i) => {
    if (start < end || !opensInCode(line, start)) return;
    const close = markers.slice(i + 1).find((at) => closesInCode(line, at));
    if (close === undefined) return;
    end = close + 2;
    out.push({ text: line.slice(start + 2, close), start, end });
  });
  return out;
}

function lineScanner(kind: LineKind): (line: string) => LineDeletion[] {
  if (kind === "text") return scanLineDeletions;
  return kind === "code" ? scanCodeLine : () => [];
}

/** Each line's deletions, a code block's lines read by the rule for code. */
export function scanDeletionsByLine(lines: readonly string[]): LineDeletion[][] {
  const kinds = lineKinds(lines);
  return lines.map((line, i) => lineScanner(kinds[i])(line));
}

interface Scan {
  deletions: ClozeDeletion[];
  /** Every text `keyOrder` counts. */
  keyed: string[];
  /** How many of those an earlier version read as deletions. */
  earlier: number;
}

function scan(source: string): Scan {
  const deletions: ClozeDeletion[] = [];
  const keyed: string[] = [];
  if (!source.includes("==")) return { deletions, keyed, earlier: 0 };
  const lines = source.split("\n");
  const kinds = lineKinds(lines);
  const later: ClozeDeletion[] = [];
  lines.forEach((line, lineIndex) => {
    const counted = scanLineDeletions(line);
    const first = keyed.length;
    keyed.push(...counted.map((d) => d.text));
    lineScanner(kinds[lineIndex])(line).forEach((d, indexInLine) => {
      const at = counted.findIndex((c) => c.start === d.start && c.end === d.end);
      const deletion = { ...d, order: deletions.length, keyOrder: first + at, lineIndex, indexInLine, inCode: kinds[lineIndex] === "code" };
      deletions.push(deletion);
      if (at < 0) later.push(deletion);
    });
  });
  const earlier = keyed.length;
  // One the older count never saw comes after all of it, so no other place shifts.
  for (const deletion of later) deletion.keyOrder = keyed.push(deletion.text) - 1;
  return { deletions, keyed, earlier };
}

/** Deletions in a multi-line source, in document order. Deletions never span lines. */
export function scanClozeDeletions(source: string): ClozeDeletion[] {
  return scan(source).deletions;
}

/** The text at every `keyOrder`, those that are no deletion included, for tokens that name a position. */
export function keyedDeletionTexts(source: string): string[] {
  return scan(source).keyed;
}

/** True when versions that read every `==x==` in a code block numbered this source's deletions differently. */
export function hadOtherClozeNumbers(source: string): boolean {
  const { deletions, earlier } = scan(source);
  return deletions.length !== earlier || deletions.some((d) => d.order !== d.keyOrder);
}

/** True when the source holds at least one deletion. */
export function hasClozeDeletion(source: string): boolean {
  return scanClozeDeletions(source).length > 0;
}

/** The source with every deletion, markers included, swapped for what `replace` returns. */
export function replaceClozeDeletions(source: string, replace: (deletion: ClozeDeletion) => string): string {
  const deletions = scanClozeDeletions(source);
  if (deletions.length === 0) return source;
  const lines = source.split("\n");
  // Right to left, so earlier offsets on a line stay valid.
  const texts = deletions.map(replace);
  for (let i = deletions.length - 1; i >= 0; i--) {
    const { lineIndex, start, end } = deletions[i];
    lines[lineIndex] = lines[lineIndex].slice(0, start) + texts[i] + lines[lineIndex].slice(end);
  }
  return lines.join("\n");
}

/** The source with every deletion swapped for `blank`, as a question shows it. */
export function blankClozeDeletions(source: string, blank: string): string {
  return replaceClozeDeletions(source, () => blank);
}

/** The source with `edit` applied to each line outside its code blocks, where markdown reads nothing. */
export function editProse(source: string, edit: (line: string) => string): string {
  const lines = source.split("\n");
  const code = codeBlockLines(lines);
  return lines.map((line, i) => (code[i] ? line : edit(line))).join("\n");
}

/** One line of the source to show on its own; a line of code keeps the fences that make it code. */
export function lineAlone(source: string, lineIndex: number): string {
  const lines = source.split("\n");
  const kinds = lineKinds(lines);
  if (kinds[lineIndex] !== "code") return lines[lineIndex];
  const close = kinds.indexOf("fence", lineIndex);
  const shown = [lines[kinds.lastIndexOf("fence", lineIndex)], lines[lineIndex]];
  if (close >= 0) shown.push(lines[close]);
  return shown.join("\n");
}

/** The source with its code blocks and code spans blanked out, length and lines kept. */
export function blankCode(source: string): string {
  const lines = source.split("\n");
  const code = codeBlockLines(lines);
  return lines
    .map((line, i) => {
      if (code[i]) return " ".repeat(line.length);
      let out = line;
      for (const [from, to] of inlineCodeSpans(line)) out = out.slice(0, from) + " ".repeat(to - from) + out.slice(to);
      return out;
    })
    .join("\n");
}
