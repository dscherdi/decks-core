/** Ticking a PDF's chapters for a notebook: what a tick means for a chapter and its sections. */

import type { ChapterNode } from "../pdf/pdf";
import { pageHeat, summarizeHeat } from "./coverage";
import { sectionHasNothingToLearn } from "./exam-blueprint";

export type PickState = "on" | "partial" | "off";

/** A node and everything under it. */
export function subtreeIds(node: ChapterNode): string[] {
  return [node.id, ...node.children.flatMap(subtreeIds)];
}

export function pickState(node: ChapterNode, selected: ReadonlySet<string>): PickState {
  if (selected.has(node.id)) return "on";
  return subtreeIds(node).some((id) => selected.has(id)) ? "partial" : "off";
}

/** The chapters above a node, outermost first; null when it is not in the outline. */
function ancestorsOf(nodes: readonly ChapterNode[], id: string, path: ChapterNode[] = []): ChapterNode[] | null {
  for (const n of nodes) {
    if (n.id === id) return path;
    const found = ancestorsOf(n.children, id, [...path, n]);
    if (found) return found;
  }
  return null;
}

/** Ticking a chapter ticks its sections; unticking a ticked or partly ticked one clears them. */
export function togglePick(
  node: ChapterNode,
  selected: ReadonlySet<string>,
  chapters: readonly ChapterNode[],
): Set<string> {
  const next = new Set(selected);
  const ids = subtreeIds(node);
  if (pickState(node, selected) === "off") for (const id of ids) next.add(id);
  else for (const id of ids) next.delete(id);
  // A chapter's own tick reads all its pages, so it holds only while every section is ticked.
  for (const parent of (ancestorsOf(chapters, node.id) ?? []).reverse()) {
    if (parent.children.every((c) => next.has(c.id))) next.add(parent.id);
    else next.delete(parent.id);
  }
  return next;
}

export function allIds(chapters: readonly ChapterNode[]): string[] {
  return chapters.flatMap(subtreeIds);
}

/** What a chapter's row says besides its title. */
export interface ChapterFacts {
  pages: number[];
  /** Read pages that have cards, of the pages read; null when none was read. */
  covered: { covered: number; total: number } | null;
  /** Read, and nothing examinable on any page. */
  nothingToAsk: boolean;
  sections: number;
  /** Sections ticked or partly ticked. */
  sectionsChosen: number;
}

export function chapterFacts(
  node: ChapterNode,
  selected: ReadonlySet<string>,
  read: {
    cardsByPage: Readonly<Record<number, number>>;
    sourcedPages: ReadonlySet<number>;
    extracted: ReadonlySet<number>;
    conceptsPerPage: Readonly<Record<number, number>>;
  },
): ChapterFacts {
  const pages: number[] = [];
  for (let p = node.startPage; p <= node.endPage; p++) pages.push(p);
  const cells = pageHeat(node.startPage, node.endPage, read.sourcedPages, read.cardsByPage);
  const heat = cells.length > 0 ? summarizeHeat(cells) : null;
  return {
    pages,
    covered: heat ? { covered: heat.covered, total: heat.total } : null,
    nothingToAsk: sectionHasNothingToLearn(pages, read.extracted, read.conceptsPerPage),
    sections: node.children.length,
    sectionsChosen: node.children.filter((c) => pickState(c, selected) !== "off").length,
  };
}
