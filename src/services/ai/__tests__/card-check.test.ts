import { checkBatches, checkBatchesFor, checkBatchesOver, findingOf, markedExcerpt, mayBeWrong, suggestedCard, withExcerpt, type CheckedCard } from "../card-check";
import { fixActionFor } from "../fixes";

const card = (id: string, page?: number): CheckedCard => ({
  id,
  form: "basic",
  card: { front: `Q${id}`, back: `A${id}`, notes: "", ...(page ? { page } : {}) },
});
const page = (n: number, text = `text ${n}`) => ({ page: n, text });
const flagged = (fix: string) => ({ verdict: "flagged" as const, codes: ["wrong_fact" as const], fix });

describe("a stored remark", () => {
  const source = "[p. 7]\nThe pump runs on ATP. For each ATP it splits, the pump carries 3 Na⁺ out of the\ncell and 2 K⁺ into it. It never stops.";

  it("shows its quote inside the text it is from, and survives being read back", () => {
    const fix = withExcerpt("WRONG: The numbers are swapped.\nQUOTE: 3 Na⁺ out of the cell and 2 K⁺ into it\nBACK: 3 out,\n2 in", source);
    expect(findingOf(flagged(fix))).toEqual({
      wrong: "The numbers are swapped.",
      back: "3 out,\n2 in",
      excerpt: "For each ATP it splits, the pump carries ==3 Na⁺ out of the cell and 2 K⁺ into it.==",
    });
  });

  it("loses a quote the source does not hold, and stays as it is without one", () => {
    expect(withExcerpt("WRONG: x\nQUOTE: made up words\nFRONT: Which?", source)).toBe("WRONG: x\nFRONT: Which?");
    for (const fix of ["WRONG: x\nBACK: y", "WHY: Unclear.\nFRONT: Which?", "Split it.", ""]) expect(withExcerpt(fix, source)).toBe(fix);
  });

  it("finds a quote written with other maths marks, and never marks half a formula", () => {
    const maths = "First. A sequence is Cauchy when for all $n \\geq M$ and all $k \\geq M$ the distance is small. Next.";
    expect(markedExcerpt(maths, "“for all \\(n \\geq M\\) and all”")).toBe(
      "A sequence is Cauchy when ==for all $n \\geq M$ and all== $k \\geq M$ the distance is small.",
    );
    expect(markedExcerpt(maths, "n \\geq")).toBe("A sequence is Cauchy when for all ==$n \\geq M$== and all $k \\geq M$ the distance is small.");
    const long = `${"word ".repeat(60)}the point ${"more ".repeat(60)}`;
    expect(markedExcerpt(long, "the point")).toMatch(/^… (word )+==the point== (more )+…$/);
  });

  it("waits for a decision only while it is flagged", () => {
    expect(mayBeWrong(flagged("WRONG: x"))).toBe(true);
    expect(mayBeWrong({ ...flagged("WRONG: x"), verdict: "pass" })).toBe(false);
  });
});

describe("batching cards with their pages", () => {
  const pages = Array.from({ length: 10 }, (_, i) => page(i + 1));

  it("sends the cards' pages and one either side, and leaves out cards with no page of the source", () => {
    const [batch, ...rest] = checkBatches([card("b", 6), card("a", 4), card("none"), card("far", 99)], pages);
    expect(rest).toEqual([]);
    expect(batch.cards.map((c) => c.id)).toEqual(["a", "b"]);
    expect(batch.source.match(/\[p\. \d+\]/g)).toEqual(["[p. 3]", "[p. 4]", "[p. 5]", "[p. 6]", "[p. 7]"]);
  });

  it("starts a new batch at 24 cards, and where the pages between would be too long", () => {
    const many = Array.from({ length: 30 }, (_, i) => card(String(i), 2));
    expect(checkBatches(many, pages).map((b) => b.cards.length)).toEqual([24, 6]);
    const long = pages.map((p) => page(p.page, "x".repeat(20_000)));
    expect(checkBatches([card("a", 1), card("b", 9)], long).map((b) => b.cards.map((c) => c.id))).toEqual([["a"], ["b"]]);
  });

  it("sends a note's whole text with each batch, and nothing for an empty note", () => {
    const many = Array.from({ length: 25 }, (_, i) => card(String(i)));
    expect(checkBatchesOver(many, " note ").map((b) => [b.cards.length, b.source])).toEqual([[24, "note"], [1, "note"]]);
    expect(checkBatchesOver(many, "  ")).toEqual([]);
  });

  it("puts a card without a place in the source in a batch of its own", () => {
    expect(checkBatchesFor([card("a", 1), card("none")], { pages }).map((b) => [b.cards.map((c) => c.id), b.source !== ""])).toEqual([[["a"], true], [["none"], false]]);
    expect(checkBatchesFor([card("a"), card("b")], null)).toEqual([{ cards: [card("a"), card("b")], source: "" }]);
  });
});

describe("a suggestion", () => {
  it("is offered only where it still works as the card it is, and no style fix beside it", () => {
    expect(fixActionFor(["wrong_fact", "two_facts"])).toBeNull();
    const basic = { front: "Q", back: "A", notes: "n", page: 3 };
    expect(suggestedCard(basic, { back: "B" }, "basic")).toEqual({ ...basic, back: "B" });
    expect(suggestedCard(basic, {}, "basic")).toBeNull();
    expect(suggestedCard(basic, { back: "No options here" }, "mcq")).toBeNull();
    expect(suggestedCard(basic, { back: "- [ ] one\n- [x] two\n- [ ] three" }, "mcq")).not.toBeNull();
  });
});
