/**
 * Cloze deletions inside MathJax (`$ … ==answer== … $`) can't go through the
 * usual `==text==` → `<mark>` → blank-span path: MathJax owns the `$…$` span, so
 * `==` would be literal (invalid) LaTeX and never becomes a `<mark>`.
 *
 * This pure transform runs BEFORE markdown rendering. It rewrites only the
 * `==…==` that fall inside a math span into valid LaTeX (blank / reveal /
 * context) and leaves out-of-math clozes as `==…==` for the existing
 * `<mark>`-based post-processor — returning the active index adjusted to the
 * non-math clozes so the two index spaces stay aligned. A cloze in a code block
 * gets its own delimiters and counts as a `<mark>`. A card with neither is
 * returned unchanged with `markActiveIndex === activeOrder`.
 */

import type { ClozeShowContext } from "../database/types";
import { blankCode, scanClozeDeletions } from "./cloze-scanner";

// `$$…$$` (block) first, then inline `$…$` (no unescaped `$` inside).
const MATH_REGEX = /\$\$([\s\S]+?)\$\$|\$((?:\\\$|[^$])+?)\$/g;

const MATH_BLANK = "\\boxed{?}"; // the active cloze — answer this
const MATH_HIDDEN = "\\boxed{\\cdots}"; // other hidden clozes in the same span

/** Around a cloze in a code block, which markdown leaves alone; the renderer makes a `<mark>` of what is between. */
export const CODE_CLOZE_OPEN = "\uE000";
export const CODE_CLOZE_CLOSE = "\uE001";

export interface PreparedClozeMath {
  markdown: string;
  /** The first active cloze among the `<mark>` ones, or -1 when none is outside math. */
  markActiveIndex: number;
  /** Every active cloze among the `<mark>` ones, ascending. */
  markActiveIndices: number[];
}

function mathRanges(content: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  // A `$` in code is a shell or PHP variable, never the start of a formula.
  const prose = blankCode(content);
  const re = new RegExp(MATH_REGEX.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(prose)) !== null) ranges.push([m.index, re.lastIndex]);
  return ranges;
}

function mathClozeLatex(
  answer: string,
  isActive: boolean,
  mode: ClozeShowContext,
  revealed: boolean
): string {
  if (isActive) return revealed ? `\\underline{${answer}}` : MATH_BLANK;
  return mode === "hidden" ? MATH_HIDDEN : answer;
}

export function prepareClozeMath(
  content: string,
  activeOrder: number | readonly number[],
  mode: ClozeShowContext,
  revealed: boolean
): PreparedClozeMath {
  const ranges = mathRanges(content);
  const lineStarts = [0];
  for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", at + 1)) lineStarts.push(at + 1);
  const active = new Set(typeof activeOrder === "number" ? [activeOrder] : activeOrder);

  let out = "";
  let last = 0;
  let nonMath = 0;
  const markActiveIndices: number[] = [];
  for (const deletion of scanClozeDeletions(content)) {
    const start = lineStarts[deletion.lineIndex] + deletion.start;
    const end = lineStarts[deletion.lineIndex] + deletion.end;
    out += content.slice(last, start);
    // A cloze is "in math" only when it sits strictly inside a `$…$` span. A cloze
    // that wraps or merely contains math (`==$…$==`) is NOT contained by it, so it
    // stays `==…==` for the <mark> post-processor.
    const inMath = ranges.some(([s, e]) => start >= s && end <= e);
    if (inMath) {
      out += mathClozeLatex(deletion.text, active.has(deletion.order), mode, revealed);
    } else {
      if (active.has(deletion.order)) markActiveIndices.push(nonMath);
      nonMath++;
      out += deletion.inCode ? CODE_CLOZE_OPEN + deletion.text + CODE_CLOZE_CLOSE : content.slice(start, end);
    }
    last = end;
  }
  out += content.slice(last);

  return { markdown: out, markActiveIndex: markActiveIndices[0] ?? -1, markActiveIndices };
}
