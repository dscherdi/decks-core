export interface BlockInsertion {
  from: number;
  to: number;
  insert: string;
  /** Where the caret goes, `block`'s end once inserted. */
  caret: number;
}

const isTableRow = (line: string): boolean => line.trimStart().startsWith("|");

/** Puts `block` in place of the selection on lines of its own; from inside a table it goes below the table. */
export function blockInsertion(text: string, from: number, to: number, block: string): BlockInsertion {
  const lineStart = text.lastIndexOf("\n", from - 1) + 1;
  let lineEnd = endOfLine(text, from);
  let before = from > lineStart ? "\n" : "";
  if (isTableRow(text.slice(lineStart, lineEnd))) {
    while (lineEnd < text.length && isTableRow(text.slice(lineEnd + 1, endOfLine(text, lineEnd + 1)))) {
      lineEnd = endOfLine(text, lineEnd + 1);
    }
    from = to = lineEnd;
    before = "\n\n";
  } else if (from === lineStart && lineStart > 0) {
    // Straight below a table, the line would still be read as one of its rows.
    const above = text.slice(text.lastIndexOf("\n", lineStart - 2) + 1, lineStart - 1);
    if (isTableRow(above)) before = "\n";
  }
  const after = to < text.length && text[to] !== "\n" ? "\n" : "";
  return { from, to, insert: before + block + after, caret: from + before.length + block.length };
}

function endOfLine(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
}
