import { allIds, chapterFacts, pickState, togglePick } from "../chapter-pick";
import type { ChapterNode } from "../../pdf/pdf";

const node = (id: string, startPage: number, endPage: number, children: ChapterNode[] = []): ChapterNode => ({
  id,
  title: id,
  startPage,
  endPage,
  children,
});

const ch1 = node("c1", 2, 7, [node("c1.1", 2, 2), node("c1.2", 3, 3), node("c1.ex", 7, 7)]);
const pre = node("pre", 1, 1);

describe("chapter ticks", () => {
  it("ticks a chapter with its sections and clears them again", () => {
    const on = togglePick(ch1, new Set(), [pre, ch1]);
    expect([...on].sort()).toEqual(["c1", "c1.1", "c1.2", "c1.ex"]);
    expect(pickState(ch1, on)).toBe("on");
    expect(togglePick(ch1, on, [pre, ch1]).size).toBe(0);
  });

  it("calls a chapter partly ticked when only some sections are", () => {
    const some = new Set(["c1.1", "c1.2"]);
    expect(pickState(ch1, some)).toBe("partial");
    expect(togglePick(ch1, some, [pre, ch1]).size).toBe(0);
    expect(pickState(pre, some)).toBe("off");
  });

  it("unticks the chapter when one of its sections is unticked, and ticks it when all are", () => {
    const all = togglePick(ch1, new Set(), [pre, ch1]);
    const lessOne = togglePick(ch1.children[2], all, [pre, ch1]);
    expect(lessOne.has("c1")).toBe(false);
    expect(pickState(ch1, lessOne)).toBe("partial");
    const back = togglePick(ch1.children[2], lessOne, [pre, ch1]);
    expect(back.has("c1")).toBe(true);
    expect(pickState(ch1, back)).toBe("on");
  });

  it("leaves other chapters as they are", () => {
    const ch2 = node("c2", 8, 12, [node("c2.1", 8, 9), node("c2.2", 10, 12)]);
    const next = togglePick(ch1.children[0], new Set(["c2"]), [pre, ch1, ch2]);
    expect(next.has("c2")).toBe(true);
    expect(next.has("c1.1")).toBe(true);
    expect(next.has("c1")).toBe(false);
  });

  it("lists every id in the outline", () => {
    expect(allIds([pre, ch1])).toEqual(["pre", "c1", "c1.1", "c1.2", "c1.ex"]);
  });

  it("counts read pages with cards, sections chosen, and nothing to ask about", () => {
    const facts = chapterFacts(ch1, new Set(["c1.1"]), {
      cardsByPage: { 2: 3, 3: 1 },
      sourcedPages: new Set([2, 3, 4, 7]),
      extracted: new Set([1]),
      conceptsPerPage: {},
    });
    expect(facts.covered).toEqual({ covered: 2, total: 4 });
    expect(facts.sections).toBe(3);
    expect(facts.sectionsChosen).toBe(1);
    expect(facts.nothingToAsk).toBe(false);
    const preface = chapterFacts(pre, new Set(), {
      cardsByPage: {},
      sourcedPages: new Set(),
      extracted: new Set([1]),
      conceptsPerPage: {},
    });
    expect(preface.covered).toBeNull();
    expect(preface.nothingToAsk).toBe(true);
  });
});
