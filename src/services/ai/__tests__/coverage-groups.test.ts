import type { ChapterNode } from "../../pdf/pdf";
import type { ConceptRow, ConceptState } from "../concepts";
import { chapterSpans, countCoverage, coverageLevel, groupCoverage, pageSpans } from "../coverage-groups";

const row = (id: string, page: number, state: ConceptState): ConceptRow => ({
  id,
  term: id,
  page,
  blurb: "",
  cards: state === "no_card" ? 0 : 1,
  failing: state === "failing" ? 1 : 0,
  crammed: state === "thin" ? 1 : 0,
  state,
});

const node = (id: string, title: string, startPage: number, endPage: number, children: ChapterNode[] = []): ChapterNode => ({
  id,
  title,
  startPage,
  endPage,
  children,
});

describe("coverageLevel", () => {
  it("folds failing and thin into weak", () => {
    expect(coverageLevel("holding")).toBe("covered");
    expect(coverageLevel("failing")).toBe("weak");
    expect(coverageLevel("thin")).toBe("weak");
    expect(coverageLevel("no_card")).toBe("no_card");
  });

  it("counts each level", () => {
    const rows = [row("a", 1, "holding"), row("b", 2, "thin"), row("c", 3, "failing"), row("d", 4, "no_card")];
    expect(countCoverage(rows)).toEqual({ covered: 1, weak: 2, no_card: 1, total: 4 });
  });
});

describe("chapterSpans", () => {
  it("descends past a single root that wraps the chapters", () => {
    const book = node("0", "Book", 1, 30, [node("0.0", "One", 1, 10), node("0.1", "Two", 11, 30)]);
    expect(chapterSpans([book]).map((s) => s.title)).toEqual(["One", "Two"]);
  });

  it("keeps a single chapter that has no children", () => {
    expect(chapterSpans([node("0", "Only", 1, 5)]).map((s) => s.title)).toEqual(["Only"]);
  });
});

describe("pageSpans", () => {
  it("cuts the pages in use into blocks", () => {
    expect(pageSpans([3, 4, 25], 10).map((s) => [s.from, s.to])).toEqual([
      [3, 12],
      [13, 22],
      [23, 25],
    ]);
  });

  it("is empty with no pages", () => {
    expect(pageSpans([])).toEqual([]);
  });
});

describe("groupCoverage", () => {
  const spans = [
    { id: "a", title: "Describing data", from: 1, to: 10 },
    { id: "b", title: "Probability", from: 11, to: 20 },
    { id: "c", title: "Inference", from: 21, to: 30 },
  ];

  it("puts each idea in the span holding its page and drops spans with none", () => {
    const groups = groupCoverage([row("x", 25, "no_card"), row("y", 2, "holding"), row("z", 9, "thin")], spans);
    expect(groups.map((g) => [g.title, g.rows.map((r) => r.id)])).toEqual([
      ["Describing data", ["y", "z"]],
      ["Inference", ["x"]],
    ]);
    expect(groups[0].count).toEqual({ covered: 1, weak: 1, no_card: 0, total: 2 });
  });

  it("gathers ideas outside every span in a last group", () => {
    const groups = groupCoverage([row("x", 40, "no_card"), row("y", 44, "holding")], spans);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ id: "other", title: null, from: 40, to: 44 });
  });
});
