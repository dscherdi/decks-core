import { AiCardCheckService } from "../AiCardCheckService";
import {
  checkBatches,
  checkBatchesOver,
  findingOf,
  findingVerdict,
  markedExcerpt,
  mayBeWrong,
  parseCardCheck,
  suggestedCard,
  type CheckedCard,
} from "../card-check";
import type { CardVerdict } from "../critique-prompt";
import { fixActionFor } from "../fixes";
import { joinVerdicts } from "../quality-check";
import type { HttpClient, HttpRequest, HttpResponse } from "../HttpClient";

const card = (id: string, page?: number, front = `Q${id}`, back = `A${id}`): CheckedCard => ({
  id,
  card: { front, back, notes: "", ...(page ? { page } : {}) },
});
const page = (n: number, text = `text ${n}`) => ({ page: n, text });

describe("reading the check's reply", () => {
  const source = "[p. 7]\nThe pump runs on ATP. For each ATP it splits, the pump carries 3 Na⁺ out of the\ncell and 2 K⁺ into it. It never stops.";
  const batch = { source, cards: [card("a", 6), card("b", 7, "How many ions?", "2 out, 3 in")] };

  it("maps a block to its card by number, with the text, the new back and the page's words", () => {
    const reply = "#2\nWRONG: The numbers are swapped.\nQUOTE: 3 Na⁺ out of the cell and 2 K⁺ into it\nBACK: 3 out,\n2 in";
    expect(parseCardCheck(reply, batch)).toEqual([
      {
        id: "b",
        wrong: "The numbers are swapped.",
        back: "3 out,\n2 in",
        excerpt: "For each ATP it splits, the pump carries ==3 Na⁺ out of the cell and 2 K⁺ into it.==",
      },
    ]);
  });

  it("ignores NONE, numbers nobody asked about, a block without a reason and text that changes nothing", () => {
    expect(parseCardCheck("NONE", batch)).toEqual([]);
    expect(parseCardCheck("#9\nWRONG: x\n#1\nBACK: y", batch)).toEqual([]);
    expect(parseCardCheck("#2\nWRONG: x\nBACK: 2 out, 3 in", batch)).toEqual([{ id: "b", wrong: "x" }]);
  });

  it("drops a quote the source does not hold", () => {
    expect(markedExcerpt(source, "4 Na⁺ out of the cell")).toBeUndefined();
    expect(parseCardCheck("#2\nWRONG: x\nQUOTE: made up words", batch)[0].excerpt).toBeUndefined();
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

  it("survives being stored as a verdict and read back", () => {
    const [finding] = parseCardCheck("#2\nWRONG: Swapped.\nQUOTE: runs on ATP\nBACK: 3 out\n\n- 2 in", batch);
    const verdict = findingVerdict(finding);
    expect(mayBeWrong(verdict)).toBe(true);
    const { id, ...rest } = finding;
    expect(id).toBe("b");
    expect(findingOf(verdict)).toEqual(rest);
    expect(mayBeWrong({ ...verdict, verdict: "pass" })).toBe(false);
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
});

describe("a finding beside the style critique", () => {
  const style: CardVerdict = { id: "b", verdict: "flagged", codes: ["two_facts"], fix: "Split it" };
  const wrong = findingVerdict({ id: "b", wrong: "Swapped.", back: "3 out" });

  it("keeps the finding's text whichever pass ends first", () => {
    for (const joined of [joinVerdicts(style, wrong), joinVerdicts(wrong, style)]) {
      expect(joined.codes).toEqual(["wrong_fact", "two_facts"]);
      expect(findingOf(joined)?.back).toBe("3 out");
    }
    expect(joinVerdicts(wrong, { id: "b", verdict: "pass", codes: [], fix: "" })).toEqual(wrong);
    expect(joinVerdicts(style, { id: "b", verdict: "pass", codes: [], fix: "" }).verdict).toBe("pass");
  });

  it("offers no style fix, and only a suggestion that still works as the card it is", () => {
    expect(fixActionFor(["wrong_fact", "two_facts"])).toBeNull();
    const basic = { front: "Q", back: "A", notes: "n", page: 3 };
    expect(suggestedCard(basic, { wrong: "x", back: "B" }, "basic")).toEqual({ ...basic, back: "B" });
    expect(suggestedCard(basic, { wrong: "x" }, "basic")).toBeNull();
    expect(suggestedCard(basic, { wrong: "x", back: "No options here" }, "mcq")).toBeNull();
    expect(suggestedCard(basic, { wrong: "x", back: "- [ ] one\n- [x] two\n- [ ] three" }, "mcq")).not.toBeNull();
  });
});

describe("AiCardCheckService", () => {
  const sse = (text: string): string => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
  class CheckHttp implements HttpClient {
    bodies: Array<{ model: string; cardCheck: { source: string; cards: unknown[] } }> = [];
    constructor(private readonly replies: Array<string | Error>) {}
    async request(): Promise<HttpResponse> {
      throw new Error("not streamed");
    }
    async stream(req: HttpRequest, onChunk: (t: string) => void): Promise<void> {
      const reply = this.replies[this.bodies.length];
      this.bodies.push(JSON.parse(req.body ?? "{}"));
      if (reply instanceof Error) throw reply;
      onChunk(sse(reply));
    }
  }
  const pro = { provider: "decks-pro" as const, model: "decks-tier-fast", apiKey: "dk" };
  const batches = [
    { cards: [card("a", 1)], source: "one" },
    { cards: [card("b", 2)], source: "two" },
  ];

  it("reports what was found and which cards were compared, leaving out a batch that failed", async () => {
    const http = new CheckHttp(["#1\nWRONG: No.", new Error("gone")]);
    const result = await new AiCardCheckService(http).check(pro, batches);
    expect(result).toEqual({ findings: [{ id: "a", wrong: "No." }], checked: ["a"] });
    expect(http.bodies[0]).toEqual({
      model: "decks-card-check",
      stream: true,
      cardCheck: { source: "one", cards: [{ front: "Qa", back: "Aa", notes: "", page: 1 }] },
    });
  });

  it("asks nothing of another provider", async () => {
    const http = new CheckHttp([]);
    const result = await new AiCardCheckService(http).check({ provider: "openai", model: "m", apiKey: "k" }, batches);
    expect(result).toEqual({ findings: [], checked: [] });
    expect(http.bodies).toEqual([]);
  });
});
