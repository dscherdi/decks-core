/** Coverage by chapter: the three states a reader sees, and ideas grouped by where they sit. */

import type { ChapterNode } from "../pdf/pdf";
import type { ConceptRow, ConceptState } from "./concepts";

/** Missed often and one card only read as one state: the card needs work, not company. */
export type CoverageLevel = "covered" | "weak" | "no_card";

export function coverageLevel(state: ConceptState): CoverageLevel {
  if (state === "holding") return "covered";
  if (state === "no_card") return "no_card";
  return "weak";
}

export interface CoverageCount {
  covered: number;
  weak: number;
  no_card: number;
  total: number;
}

export function countCoverage(rows: readonly ConceptRow[]): CoverageCount {
  const out: CoverageCount = { covered: 0, weak: 0, no_card: 0, total: rows.length };
  for (const row of rows) out[coverageLevel(row.state)] += 1;
  return out;
}

/** A span of the source, inclusive. `title` is null where the UI names it by its pages. */
export interface CoverageSpan {
  id: string;
  title: string | null;
  from: number;
  to: number;
}

export interface CoverageGroup extends CoverageSpan {
  rows: ConceptRow[];
  count: CoverageCount;
}

/** An outline's chapters, below any single root that only wraps them (a book's title). */
export function chapterSpans(chapters: readonly ChapterNode[]): CoverageSpan[] {
  let level = chapters;
  while (level.length === 1 && level[0].children.length > 1) level = level[0].children;
  return level.map((c) => ({ id: c.id, title: c.title, from: c.startPage, to: c.endPage }));
}

/** Pages in blocks of `size`, from the first page to the last, for a source with no outline. */
export function pageSpans(pages: readonly number[], size = 10): CoverageSpan[] {
  if (pages.length === 0) return [];
  const first = Math.min(...pages);
  const last = Math.max(...pages);
  const out: CoverageSpan[] = [];
  for (let from = first; from <= last; from += size) {
    const to = Math.min(last, from + size - 1);
    out.push({ id: `pages-${from}`, title: null, from, to });
  }
  return out;
}

/** Ideas in the span that holds their page; ideas outside every span form a last group. */
export function groupCoverage(
  rows: readonly ConceptRow[],
  spans: readonly CoverageSpan[],
): CoverageGroup[] {
  const buckets = spans.map(() => [] as ConceptRow[]);
  const rest: ConceptRow[] = [];
  for (const row of rows) {
    const at = spans.findIndex((s) => row.page >= s.from && row.page <= s.to);
    if (at === -1) rest.push(row);
    else buckets[at].push(row);
  }
  const out: CoverageGroup[] = [];
  const push = (span: CoverageSpan, items: ConceptRow[]): void => {
    if (items.length === 0) return;
    const sorted = [...items].sort((a, b) => a.page - b.page);
    out.push({ ...span, rows: sorted, count: countCoverage(sorted) });
  };
  spans.forEach((span, i) => push(span, buckets[i]));
  if (rest.length > 0) {
    const pages = rest.map((r) => r.page);
    push({ id: "other", title: null, from: Math.min(...pages), to: Math.max(...pages) }, rest);
  }
  return out;
}
