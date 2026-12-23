const HEAD_RE = /^\s*#(\d+)\b[^\n]*$/;

/** The blocks of a reply that names cards by number, each without its `#n` line. */
export function numberedBlocks(reply: string): Array<{ n: number; lines: string[] }> {
  const blocks: Array<{ n: number; lines: string[] }> = [];
  for (const line of reply.split("\n")) {
    const head = HEAD_RE.exec(line);
    if (head) blocks.push({ n: Number(head[1]), lines: [] });
    else blocks[blocks.length - 1]?.lines.push(line);
  }
  return blocks;
}

const LABEL_RE = /^\s*([A-Z]+)\s*:\s?(.*)$/;

/** The text after each `LABEL:` line, up to the next one; an empty string for a label that is not there. */
export function labelledText<L extends string>(lines: readonly string[], labels: readonly L[]): Record<L, string> {
  const text = Object.fromEntries(labels.map((l) => [l, ""])) as Record<L, string>;
  let at: L | null = null;
  for (const line of lines) {
    const m = LABEL_RE.exec(line);
    const label = m ? labels.find((l) => l === m[1]) : undefined;
    if (m && label) {
      at = label;
      text[at] = m[2];
    } else if (at) text[at] += `\n${line}`;
  }
  for (const label of labels) text[label] = text[label].trim();
  return text;
}
