import { AiCardCheckService, type CardCheckJob, type CardOutcome } from "../AiCardCheckService";
import type { GenerationForm } from "../generation-prompt";
import type { HttpClient, HttpRequest, HttpResponse } from "../HttpClient";

interface Sent {
  model: string;
  cardReview: { form: string; source: string; cards: Array<{ front: string; back: string; notes: string; page?: number }> };
}
type Reply = { lines: object[]; breaks?: boolean };

/** Streams each reply cut into small pieces, as a network does. */
function backend(reply: (body: Sent) => Reply): { http: HttpClient; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    http: {
      request: async (): Promise<HttpResponse> => {
        throw new Error("not streamed");
      },
      stream: async (req: HttpRequest, onChunk: (t: string) => void): Promise<void> => {
        const body = JSON.parse(req.body ?? "{}") as Sent;
        sent.push(body);
        const { lines, breaks } = reply(body);
        const text = lines.map((l) => `${JSON.stringify(l)}\n`).join("");
        for (const piece of text.match(/[\s\S]{1,7}/g) ?? []) onChunk(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
        if (breaks) throw new Error("gone");
        onChunk("data: [DONE]\n\n");
      },
    },
  };
}

const pro = { provider: "decks-pro" as const, model: "decks-tier-fast", apiKey: "dk" };
const job = (...cards: Array<[string, string, GenerationForm?]>): CardCheckJob => ({
  cards: cards.map(([front, back, form = "basic"], i) => ({ id: `c${i}`, form, card: { front, back, notes: "", page: i + 1 } })),
  source: { pages: [1, 2, 3].map((page) => ({ page, text: `The text of page ${page}.` })) },
});
async function run(reply: (body: Sent) => Reply, work: CardCheckJob): Promise<{ outcomes: CardOutcome[]; sent: Sent[]; through: string[][] }> {
  const { http, sent } = backend(reply);
  const through: string[][] = [];
  const outcomes = await new AiCardCheckService(http).run(pro, work, { onThrough: (ids) => through.push(ids) });
  return { outcomes, sent, through };
}

describe("having finished cards looked over", () => {
  it("sends the cards with their pages, and says which ones are through as it hears of it", async () => {
    const { sent, outcomes, through } = await run(() => ({ lines: [{ done: [1, 2] }] }), job(["Q1?", "A"], ["Q2?", "B"]));
    expect(sent).toHaveLength(1);
    expect(sent[0].model).toBe("decks-card-review");
    expect(sent[0].cardReview).toEqual({
      form: "basic",
      source: "[p. 1]\nThe text of page 1.\n\n[p. 2]\nThe text of page 2.\n\n[p. 3]\nThe text of page 3.",
      cards: [
        { front: "Q1?", back: "A", notes: "", page: 1 },
        { front: "Q2?", back: "B", notes: "", page: 2 },
      ],
    });
    expect({ outcomes, through }).toEqual({ outcomes: [], through: [["c0", "c1"]] });
  });

  it("takes over a corrected card, whose later line replaces the mark it had", async () => {
    const { outcomes } = await run(
      () => ({
        lines: [
          { n: 1, codes: ["wrong_fact"], fix: "WRONG: Not n." },
          { n: 2, codes: ["wrong_fact", "two_facts"], fix: "WRONG: No.\nQUOTE: text of page 2" },
          { done: [3] },
          { n: 1, card: { front: "Q1 of a sample?", back: "n - 1", notes: "" } },
        ],
      }),
      job(["Q1?", "n"], ["Q2?", "B"], ["Q3?", "C"]),
    );
    expect(outcomes).toEqual([
      { id: "c0", card: { front: "Q1 of a sample?", back: "n - 1", notes: "", page: 1 } },
      { id: "c1", verdict: { id: "c1", verdict: "flagged", codes: ["wrong_fact", "two_facts"], fix: "WRONG: No.\nQUOTE: The ==text of page 2.==" } },
    ]);
  });

  it("asks once for each kind of card", async () => {
    const { sent } = await run(() => ({ lines: [{ done: [1] }] }), job(["Q1?", "A"], ["Which?", "- [x] 2\n- [ ] 3", "mcq"]));
    expect(sent.map((b) => [b.cardReview.form, b.cardReview.cards.length])).toEqual([["basic", 1], ["mcq", 1]]);
  });

  it("keeps what came before a reply broke off", async () => {
    const marked = { n: 1, codes: ["unclear"], fix: "WHY: Of what?" };
    const { outcomes, through } = await run(() => ({ lines: [marked, { done: [2] }], breaks: true }), job(["Q1?", "A"], ["Q2?", "B"], ["Q3?", "C"]));
    expect(outcomes.map((o) => o.id)).toEqual(["c0"]);
    expect(through).toEqual([["c1"]]);
  });

  it("ignores a line it cannot read, a card nobody asked about and a code it does not know", async () => {
    const { outcomes } = await run(() => ({ lines: [{ n: 9, codes: ["unclear"], fix: "x" }, { n: 1, codes: ["later_code"], fix: "x" }] }), job(["Q1?", "A"]));
    expect(outcomes).toEqual([{ id: "c0" }]);
  });

  it("asks nothing of another provider", async () => {
    const { http, sent } = backend(() => ({ lines: [] }));
    const out = await new AiCardCheckService(http).run({ provider: "openai", model: "m", apiKey: "k" }, job(["Q1?", "A"]));
    expect(out).toEqual([]);
    expect(sent).toEqual([]);
  });
});
