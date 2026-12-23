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
