import { AiCardCheckService } from "../AiCardCheckService";
import type { CheckedCard } from "../card-check";
import { parseVerdicts, type CardVerdict, type RubricCode } from "../critique-prompt";
import { fixActionFor } from "../fixes";
import type { HttpClient, HttpRequest, HttpResponse } from "../HttpClient";
import { givesAnswerAway, joinVerdicts, parseQualityCheck, qualityVerdict, wordingOf, worthOf } from "../quality-check";

const card = (id: string, front: string, back: string): CheckedCard => ({ id, card: { front, back, notes: "" } });
const verdict = (codes: RubricCode[], fix = "", said: CardVerdict["verdict"] = "flagged"): CardVerdict => ({ id: "a", verdict: said, codes, fix });

describe("reading the check's reply", () => {
  const cards = [
    card("a", "What does it mean for a random variable to be uniform?", "It takes on each value with the same probability."),
    card("b", "Under whom and when did Turing get his PhD?", "Under Church at Princeton, in 1938."),
  ];

  it("maps each block to its card, with the reason and the new question", () => {
    const reply =
      "#1\nPROBLEM: AMBIGUOUS\nWHY: A continuous one has constant density.\nFRONT: What does it mean for a discrete random variable to be uniform?\n#2\nPROBLEM: SIDE_DETAIL\nWHY: A biographical detail.";
    expect(parseQualityCheck(reply, cards)).toEqual([
      { id: "a", code: "ambiguous", why: "A continuous one has constant density.", front: "What does it mean for a discrete random variable to be uniform?" },
      { id: "b", code: "side_detail", why: "A biographical detail." },
    ]);
  });

  it("leaves out NONE, unknown numbers and kinds, a missing reason and a second word on the same card", () => {
    expect(parseQualityCheck("NONE", cards)).toEqual([]);
    expect(parseQualityCheck("#7\nPROBLEM: UNCLEAR\nWHY: x\n#1\nPROBLEM: BORING\nWHY: x\n#2\nPROBLEM: TRIVIAL", cards)).toEqual([]);
    expect(parseQualityCheck("#1\nPROBLEM: unclear, no subject\nWHY: x\n#1\nPROBLEM: TRIVIAL\nWHY: y", cards)).toEqual([{ id: "a", code: "unclear", why: "x" }]);
  });

  it("offers no new question that tells the answer, changes nothing or belongs to a card not worth it", () => {
    const told = "#1\nPROBLEM: UNCLEAR\nWHY: x\nFRONT: Ist eine Matrix mit $n$ verschiedenen Eigenwerten diagonalisierbar?";
    expect(parseQualityCheck(told, [card("a", "Was folgt nach Korollar 7.9?", "Dann ist $A$ diagonalisierbar.")])[0]).not.toHaveProperty("front");
    expect(parseQualityCheck(`#1\nPROBLEM: UNCLEAR\nWHY: x\nFRONT: ${cards[0].card.front}`, cards)[0]).not.toHaveProperty("front");
    expect(parseQualityCheck("#1\nPROBLEM: TRIVIAL\nWHY: x\nFRONT: Another question?", cards)[0]).not.toHaveProperty("front");
  });

  it("keeps a question whose blanks survive, and drops one that lost them", () => {
    const cloze = [card("a", "The ==pump== carries ions.", "")];
    const reply = (front: string): string => `#1\nPROBLEM: UNCLEAR\nWHY: x\nFRONT: ${front}`;
    expect(parseQualityCheck(reply("In a nerve cell, the ==pump== carries ions."), cloze)[0].front).toBe("In a nerve cell, the ==pump== carries ions.");
    expect(parseQualityCheck(reply("In a nerve cell, the pump carries ions."), cloze)[0]).not.toHaveProperty("front");
  });
});

describe("a question that tells its answer", () => {
  it("names a blank, or most of the words the old question kept back", () => {
    expect(givesAnswerAway("Does it bind the free enzyme?", { front: "Where does it bind?", back: "It binds the ==free enzyme==." })).toBe(true);
    expect(givesAnswerAway("Does exponential backoff decide when to send?", { front: "Which protocol decides?", back: "Exponential backoff." })).toBe(true);
  });

  it("may repeat what the old one already said, or name the topic", () => {
    const uniform = { front: "What is a uniform random variable?", back: "Each value has the same probability." };
    expect(givesAnswerAway("What is a discrete uniform random variable?", uniform)).toBe(false);
    expect(givesAnswerAway("What is $f_p(0)$ for the Bernoulli pdf?", { front: "What is $f_p$?", back: "$p$" })).toBe(false);
  });
});

describe("what a verdict says", () => {
  const wording = qualityVerdict({ id: "a", code: "misleading", why: "Only for\ndiscrete ones.", front: "New?" });
  const worth = qualityVerdict({ id: "a", code: "side_detail", why: "An anecdote." });
  const wrong = verdict(["wrong_fact"], "WRONG: No.\nBACK: 3");
  const style = verdict(["two_facts"], "Split it.");
  const pass = verdict([], "", "pass");

  it("comes back from the stored text", () => {
    expect(wordingOf(wording)).toEqual({ code: "misleading", why: "Only for\ndiscrete ones.", front: "New?" });
    expect(worthOf(worth)).toEqual({ code: "side_detail", why: "An anecdote." });
    expect(worthOf(verdict(["trivial"], "Ask why instead."))).toEqual({ code: "trivial", why: "Ask why instead." });
    for (const other of [wrong, style, pass, undefined, verdict([], "?")]) {
      expect(wordingOf(other)).toBeNull();
      expect(worthOf(other)).toBeNull();
    }
    expect([wordingOf(worth), worthOf(wording)]).toEqual([null, null]);
  });

  it("is the weightiest one when several passes judge a card, in either order", () => {
    const codes = (a: CardVerdict, b: CardVerdict): string[][] => [joinVerdicts(a, b).codes, joinVerdicts(b, a).codes];
    expect(codes(wrong, wording)).toEqual([["wrong_fact", "misleading"], ["wrong_fact", "misleading"]]);
    expect(codes(wording, style)).toEqual([["misleading", "two_facts"], ["misleading", "two_facts"]]);
    expect(codes(worth, style)).toEqual([["two_facts", "side_detail"], ["two_facts", "side_detail"]]);
    expect(wordingOf(joinVerdicts(wording, style))?.front).toBe("New?");
    expect(joinVerdicts(worth, style).fix).toBe("Split it.");
    for (const said of [wording, worth]) expect([joinVerdicts(said, pass), joinVerdicts(pass, said)]).toEqual([said, said]);
    expect(worthOf(joinVerdicts(qualityVerdict({ id: "a", code: "trivial", why: "Guessable." }), verdict(["trivial"], "Drop it.")))?.why).toBe("Guessable.");
  });

  it("offers no fix for a wording or a card not worth it, and still one for another fault", () => {
    expect(fixActionFor(["misleading", "two_facts"])).toBeNull();
    expect(fixActionFor(["trivial"])).toBeNull();
    expect(fixActionFor(["two_facts", "side_detail"])).toBe("split");
  });

  it("cannot be claimed by the rubric", () => {
    expect(parseVerdicts("ID: a\nVERDICT: pass\nCODES: unclear, side_detail\nFIX: x")).toEqual([{ id: "a", verdict: "pass", codes: [], fix: "" }]);
  });
});

describe("asking for the check", () => {
  it("sends the cards alone, 24 at a time, and leaves out a batch that failed", async () => {
    const sent: Array<{ model: string; qualityCheck: { cards: Array<{ front: string }> } }> = [];
    const http: HttpClient = {
      request: async (): Promise<HttpResponse> => {
        throw new Error("not streamed");
      },
      stream: async (req: HttpRequest, onChunk: (t: string) => void): Promise<void> => {
        const body = JSON.parse(req.body ?? "{}");
        sent.push(body);
        if (body.qualityCheck.cards[0].front === "Q24") throw new Error("gone");
        onChunk(`data: ${JSON.stringify({ choices: [{ delta: { content: "#2\nPROBLEM: TRIVIAL\nWHY: Guessable." } }] })}\n\ndata: [DONE]\n\n`);
      },
    };
    const cards = Array.from({ length: 50 }, (_, i) => card(`c${i}`, `Q${i}`, "A"));
    const found = await new AiCardCheckService(http).judge({ provider: "decks-pro", model: "decks-tier-fast", apiKey: "dk" }, cards);
    expect(sent.map((b) => b.qualityCheck.cards.length)).toEqual([24, 24, 2]);
    expect(sent[0].model).toBe("decks-quality-check");
    expect(sent[0].qualityCheck.cards[0]).toEqual({ front: "Q0", back: "A", notes: "" });
    expect(found.map((f) => f.id).sort()).toEqual(["c1", "c49"]);
    expect(await new AiCardCheckService(http).judge({ provider: "openai", model: "x", apiKey: "k" }, cards)).toEqual([]);
  });
});
