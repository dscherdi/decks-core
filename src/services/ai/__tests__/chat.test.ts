import {
  buildChatMessages,
  parseChatAnswer,
  recentTurns,
  CHAT_HISTORY_TURNS,
  CHAT_DECK_CARDS,
  CHAT_MAX_IMAGES,
  CHAT_CUSTOM_MAX,
  DEFAULT_CHAT_ANSWERS,
  chatAnswerOptions,
  isDefaultChatAnswers,
  turnAnswerText,
  chatHistoryChars,
  selectChatHistory,
  withoutRemoteImages,
} from "../chat";
import { AiChatService } from "../AiChatService";
import type { HttpClient, HttpRequest, HttpResponse } from "../HttpClient";

describe("parseChatAnswer", () => {
  it("reads the answer, its pages and its gaps", () => {
    const got = parseChatAnswer(
      [
        "ANSWER: Chebyshev bounds the share of values outside k standard deviations.",
        "PAGES: 73, 74",
        "GAP: Tschebyscheff-Ungleichung · p. 73",
        "GAP: Perzentilbänder · p. 77",
      ].join("\n"),
    );
    expect(got.text).toContain("Chebyshev bounds");
    expect(got.pages).toEqual([73, 74]);
    expect(got.gaps).toEqual([
      { term: "Tschebyscheff-Ungleichung", page: 73 },
      { term: "Perzentilbänder", page: 77 },
    ]);
  });

  it("keeps a multi-line answer together", () => {
    const got = parseChatAnswer("ANSWER: first line\nsecond line\nPAGES: 70");
    expect(got.text).toBe("first line\nsecond line");
    expect(got.pages).toEqual([70]);
  });

  it("takes an unlabelled reply as the answer rather than dropping it", () => {
    const got = parseChatAnswer("The source does not say.");
    expect(got.text).toBe("The source does not say.");
    expect(got.pages).toEqual([]);
    expect(got.gaps).toEqual([]);
  });

  it("deduplicates and orders the pages", () => {
    expect(parseChatAnswer("ANSWER: x\nPAGES: 74, 70, 74").pages).toEqual([70, 74]);
  });

  it("reads a gap with no page", () => {
    expect(parseChatAnswer("ANSWER: x\nGAP: Indexzahlen").gaps).toEqual([
      { term: "Indexzahlen", page: null },
    ]);
  });

  it("drops an empty gap line rather than staging a nameless one", () => {
    expect(parseChatAnswer("ANSWER: x\nGAP:\nGAP: p. 5").gaps).toEqual([]);
  });

  it("tolerates a gap written with a comma", () => {
    expect(parseChatAnswer("ANSWER: x\nGAP: Boxplots, p. 76").gaps).toEqual([
      { term: "Boxplots", page: 76 },
    ]);
  });

  it("ignores prose after the labels rather than folding it into the pages", () => {
    const got = parseChatAnswer("ANSWER: a\nPAGES:\nGAP: T · p. 73");
    expect(got.pages).toEqual([]);
    expect(got.text).toBe("a");
  });
});

describe("answers over a deck", () => {
  it("reads cards from the text, and never takes a card number for a page", () => {
    const got = parseChatAnswer("ANSWER: It bursts [card 34]. The wall holds [card 35, card 31].\nPAGES: card 34, card 35, 4", "mixed");
    expect(got.cards).toEqual([34, 35, 31]);
    expect(got.pages).toEqual([4]);
  });

  it("takes bare numbers as cards when only decks were sent, and only as a fallback", () => {
    expect(parseChatAnswer("ANSWER: It bursts.\nPAGES: 34, 35", "cards")).toMatchObject({ pages: [], cards: [34, 35] });
    expect(parseChatAnswer("ANSWER: It bursts [card 3].\nPAGES: 3, 9", "cards").cards).toEqual([3]);
    expect(parseChatAnswer("ANSWER: Nothing here.\nPAGES:", "cards")).toEqual({ text: "Nothing here.", pages: [], gaps: [] });
  });

  it("brackets cards named without brackets, and leaves a source without decks alone", () => {
    const raw = "ANSWER: The cell in card 4 bursts (cards 3 and 5).\nBEYOND: As in card 9.\nPAGES:";
    const got = parseChatAnswer(raw, "cards");
    expect(got).toMatchObject({ text: "The cell in [card 4] bursts [cards 3 and 5].", beyond: "As in [card 9].", cards: [4, 3, 5, 9] });
    expect(parseChatAnswer("ANSWER: Draw card 4 first.\nPAGES: 2")).toEqual({ text: "Draw card 4 first.", pages: [2], gaps: [] });
  });

  it("adds the rules for cards only when the source holds them", () => {
    const withDeck = buildChatMessages({ question: "Why?", source: "## Cells\n\n[card 1] What is a cell?\nAnswer: A unit" });
    expect(withDeck.system).toContain("Cite a card as [card N]");
    expect(buildChatMessages({ question: "Why?", source: "[p. 1]\nCells" }).system).not.toContain("[card N]");
  });
});

describe("recentTurns", () => {
  const history = Array.from({ length: 10 }, (_, i) => ({
    question: `q${i}`,
    answer: `a${i}`,
  }));

  it("reaches back a bounded number of turns", () => {
    expect(recentTurns(history)).toHaveLength(CHAT_HISTORY_TURNS);
    expect(recentTurns(history)[0].question).toBe("q4");
  });

  it("keeps a short history whole", () => {
    expect(recentTurns(history.slice(0, 2))).toHaveLength(2);
  });
});

describe("buildChatMessages", () => {
  it("lists the destination deck's cards, capped", () => {
    const deck = Array.from({ length: CHAT_DECK_CARDS + 10 }, (_, i) => `Front ${i}`);
    const { user } = buildChatMessages({ question: "What did I miss?", source: "[p. 1] text", deck });
    expect(user).toContain("Cards already in the destination deck:");
    expect(user).toContain(`- Front ${CHAT_DECK_CARDS - 1}`);
    expect(user).not.toContain(`- Front ${CHAT_DECK_CARDS}\n`);
  });

  it("leaves the deck out when there is none", () => {
    const { user } = buildChatMessages({ question: "q", source: "s" });
    expect(user).not.toContain("destination deck");
  });

  const base = { question: "what is the median?", source: "[p. 61] text" };

  it("puts the rubric in the system message and the source in the user one", () => {
    const { system, user } = buildChatMessages(base);
    expect(system).toContain("[p. N]");
    expect(user).toContain("[p. 61] text");
    expect(system).not.toContain("[p. 61] text");
  });

  it("sends the cards already made, so 'what did I miss' has a comparison", () => {
    const { user } = buildChatMessages({ ...base, staged: ["What is the mean?"] });
    expect(user).toContain("What is the mean?");
  });

  it("sends the known gaps as ground truth rather than leaving them to a guess", () => {
    const { user } = buildChatMessages({ ...base, uncovered: ["Perzentilband"] });
    expect(user).toContain("Perzentilband");
  });

  it("lists earlier questions and recalled exchanges before the recent ones", () => {
    const { user } = buildChatMessages({
      ...base,
      earlier: ["When is my exam?"],
      recalled: [{ question: "An analogy?", answer: "Gears." }],
      history: [{ question: "Latest?", answer: "Yes." }],
    });
    expect(user.indexOf("When is my exam?")).toBeLessThan(user.indexOf("An analogy?"));
    expect(user.indexOf("An analogy?")).toBeLessThan(user.indexOf("Latest?"));
  });

  it("asks the question last, after everything it is grounded in", () => {
    const { user } = buildChatMessages({ ...base, staged: ["x"] });
    expect(user.lastIndexOf("what is the median?")).toBeGreaterThan(
      user.indexOf("[p. 61] text"),
    );
  });
});

describe("photos in a question", () => {
  class RecordingHttp implements HttpClient {
    public bodies: Record<string, unknown>[] = [];
    async request(req: HttpRequest): Promise<HttpResponse> {
      this.bodies.push(JSON.parse(req.body ?? "{}"));
      return { status: 200, text: JSON.stringify({ choices: [{ message: { content: "ANSWER: A leaf." } }] }) };
    }
  }
  const image = { mimeType: "image/jpeg", dataBase64: "QUJD" };

  it("go to the backend beside the question, with no source text needed", async () => {
    const http = new RecordingHttp();
    const result = await new AiChatService(http).ask(
      { provider: "decks-pro", model: "decks-chat", apiKey: "DECKS-abc" },
      { question: "What is shown?", source: "", images: [image] },
    );
    expect(result.answer.text).toBe("A leaf.");
    expect(http.bodies[0].images).toEqual([image]);
    expect((http.bodies[0].chat as { question: string }).question).toBe("What is shown?");
  });

  it("are capped per question", async () => {
    const http = new RecordingHttp();
    await new AiChatService(http).ask(
      { provider: "decks-pro", model: "decks-chat", apiKey: "DECKS-abc" },
      { question: "q", source: "", images: Array.from({ length: CHAT_MAX_IMAGES + 3 }, () => image) },
    );
    expect(http.bodies[0].images).toHaveLength(CHAT_MAX_IMAGES);
  });

  it("stand in for the source text in an own-key request", () => {
    const { user } = buildChatMessages({ question: "q", source: "", images: [image] });
    expect(user).toContain("the attached photos");
  });
});

describe("answers that explain", () => {
  it("keep help from outside the sources and a question back apart from the answer", () => {
    const parsed = parseChatAnswer(
      [
        "ANSWER: Rates multiply [p. 12].",
        "The proof splits the quotient.",
        "BEYOND: Think of gears.",
        "Three turns, then two.",
        "CHECK: What is the derivative of e^(3x)?",
        "PAGES: 12, 13",
      ].join("\n"),
    );
    expect(parsed.text).toBe("Rates multiply [p. 12].\nThe proof splits the quotient.");
    expect(parsed.beyond).toBe("Think of gears.\nThree turns, then two.");
    expect(parsed.check).toBe("What is the derivative of e^(3x)?");
    expect(parsed.pages).toEqual([12, 13]);
  });

  it("keep a line that only looks like a label inside the part it belongs to", () => {
    const parsed = parseChatAnswer(
      ["ANSWER: Two steps.", "Check: is g differentiable at x?", "Gap: none here.", "CHECK: Try e^(3x).", "PAGES: 12"].join("\n"),
    );
    expect(parsed.text).toBe("Two steps.\nCheck: is g differentiable at x?\nGap: none here.");
    expect(parsed.check).toBe("Try e^(3x).");
    expect(parsed.gaps).toEqual([]);
  });

  it("still read a reply whose labels are not in capitals", () => {
    const parsed = parseChatAnswer("Answer: From the source.\nPages: 4");
    expect(parsed.text).toBe("From the source.");
    expect(parsed.pages).toEqual([4]);
  });

  it("drop an empty outside part however the model writes it", () => {
    for (const empty of ["", "none", "(none)", "N/A", "—", "Nothing."]) {
      const parsed = parseChatAnswer(`ANSWER: From the source.\nBEYOND: ${empty}\nPAGES: 3`);
      expect(parsed.beyond).toBeUndefined();
      expect(parsed.text).toBe("From the source.");
    }
  });

  it("carry both parts into a follow-up's history", () => {
    expect(turnAnswerText({ text: "A.", beyond: "B.", check: "C?" })).toBe(
      "A.\n\nNot from the source: B.\n\nYour question back: C?",
    );
    expect(turnAnswerText({ text: "A." })).toBe("A.");
  });

  it("ask for maths as LaTeX, with or without answer options", () => {
    for (const answers of [undefined, DEFAULT_CHAT_ANSWERS]) {
      expect(buildChatMessages({ question: "q", source: "[p. 1] x", answers }).system).toContain("as LaTeX: $…$ inline");
    }
  });

  it("ask for the outside part only when it is allowed, and a question back only from the tutor", () => {
    const strict = buildChatMessages({ question: "q", source: "[p. 1] x" });
    expect(strict.system).not.toContain("BEYOND");
    expect(strict.system).toContain("Answer questions about the attached source only.");

    const helped = buildChatMessages({ question: "q", source: "[p. 1] x", answers: DEFAULT_CHAT_ANSWERS });
    expect(helped.system).toContain("BEYOND:");
    expect(helped.system).not.toContain("CHECK:");

    const tutor = buildChatMessages({
      question: "q",
      source: "[p. 1] x",
      answers: { style: "tutor", length: "longer", beyond: false },
    });
    expect(tutor.system).toContain("CHECK:");
    expect(tutor.system).not.toContain("BEYOND:");
    expect(tutor.system).toContain("at least three paragraphs");
  });

  it("send a custom instruction only with the custom style", () => {
    const custom = buildChatMessages({
      question: "q",
      source: "x",
      answers: { style: "custom", length: "default", custom: "Answer in German.", beyond: true },
    });
    expect(custom.system).toContain("Answer in German.");
    const other = buildChatMessages({
      question: "q",
      source: "x",
      answers: { style: "tutor", length: "default", custom: "Answer in German.", beyond: true },
    });
    expect(other.system).not.toContain("Answer in German.");
  });
});

describe("chatAnswerOptions", () => {
  it("fills what a stored notebook lacks with the defaults", () => {
    expect(chatAnswerOptions(undefined)).toEqual(DEFAULT_CHAT_ANSWERS);
    expect(chatAnswerOptions({ style: "loud", length: "huge" })).toEqual(DEFAULT_CHAT_ANSWERS);
    expect(chatAnswerOptions({ style: "tutor", beyond: false })).toEqual({ style: "tutor", length: "default", beyond: false });
  });

  it("trims and caps the custom instruction", () => {
    const long = chatAnswerOptions({ style: "custom", custom: `  ${"x".repeat(CHAT_CUSTOM_MAX + 50)}  ` });
    expect(long.custom).toHaveLength(CHAT_CUSTOM_MAX);
    expect(chatAnswerOptions({ style: "custom", custom: "   " }).custom).toBeUndefined();
  });

  it("knows the defaults, so the chip can say so", () => {
    expect(isDefaultChatAnswers(DEFAULT_CHAT_ANSWERS)).toBe(true);
    expect(isDefaultChatAnswers({ ...DEFAULT_CHAT_ANSWERS, length: "longer" })).toBe(false);
    expect(isDefaultChatAnswers({ ...DEFAULT_CHAT_ANSWERS, beyond: false })).toBe(false);
  });

  it("go to the backend with a free question", async () => {
    const bodies: Record<string, unknown>[] = [];
    const http: HttpClient = {
      async request(req: HttpRequest): Promise<HttpResponse> {
        bodies.push(JSON.parse(req.body ?? "{}"));
        return { status: 200, text: JSON.stringify({ choices: [{ message: { content: "ANSWER: A." } }] }) };
      },
    };
    const answers = { style: "tutor", length: "shorter", beyond: true } as const;
    await new AiChatService(http).ask(
      { provider: "decks-pro", model: "decks-chat", apiKey: "DECKS-abc" },
      { question: "q", source: "x", answers },
    );
    expect((bodies[0].chat as { answers?: unknown }).answers).toEqual(answers);
  });
});

describe("selectChatHistory", () => {
  const turn = (i: number, extra = "") => ({ question: `Q${i} ${extra}`.trim(), answer: "a".repeat(1_000) });

  it("keeps everything while it fits", async () => {
    const history = [turn(0), turn(1), turn(2)];
    expect(await selectChatHistory(history, "q", 10_000)).toEqual({ recent: history, recalled: [], earlier: [] });
  });

  it("keeps the newest exchanges within the budget and lists the questions before them", async () => {
    const history = Array.from({ length: 10 }, (_, i) => turn(i));
    const picked = await selectChatHistory(history, "unrelated", 3_100);
    expect(picked.recent.map((t) => t.question)).toEqual(["Q7", "Q8", "Q9"]);
    expect(picked.earlier).toEqual(["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6"]);
    expect(picked.recalled).toEqual([]);
  });

  it("always keeps the last two, however long they are", async () => {
    const history = [turn(0), { question: "Q1", answer: "x".repeat(50_000) }, turn(2)];
    const picked = await selectChatHistory(history, "q", 100);
    expect(picked.recent.map((t) => t.question)).toEqual(["Q1", "Q2"]);
  });

  it("brings back the older exchanges that share the question's words, in their order", async () => {
    const history = [turn(0, "gears analogy"), turn(1), turn(2, "exam date"), ...Array.from({ length: 6 }, (_, i) => turn(i + 3))];
    const picked = await selectChatHistory(history, "Go back to the gears analogy", 3_100);
    expect(picked.recalled.map((t) => t.question)).toEqual(["Q0 gears analogy"]);
  });

  it("takes a ranker's order, and falls back to keywords when it fails", async () => {
    const history = Array.from({ length: 8 }, (_, i) => turn(i, i === 1 ? "gears" : ""));
    const byRanker = await selectChatHistory(history, "gears", 2_100, () => [4, 2]);
    expect(byRanker.recalled.map((t) => t.question)).toEqual(["Q2", "Q4"]);
    const failing = await selectChatHistory(history, "gears", 2_100, () => Promise.reject(new Error("offline")));
    expect(failing.recalled.map((t) => t.question)).toEqual(["Q1 gears"]);
  });

  it("gives local models the smallest budget", () => {
    expect(chatHistoryChars("decks-pro")).toBeGreaterThan(chatHistoryChars("claude"));
    expect(chatHistoryChars("claude")).toBeGreaterThan(chatHistoryChars("openai-compatible"));
  });

  it("sends the backend the recent, recalled and earlier parts", async () => {
    const bodies: Record<string, unknown>[] = [];
    const http: HttpClient = {
      async request(req: HttpRequest): Promise<HttpResponse> {
        bodies.push(JSON.parse(req.body ?? "{}"));
        return { status: 200, text: JSON.stringify({ choices: [{ message: { content: "ANSWER: A." } }] }) };
      },
    };
    const history = Array.from({ length: 60 }, (_, i) => turn(i, i === 0 ? "gears analogy" : ""));
    await new AiChatService(http).ask(
      { provider: "decks-pro", model: "decks-chat", apiKey: "DECKS-abc" },
      { question: "the gears analogy again", source: "x", history },
    );
    const chat = bodies[0].chat as { history: unknown[]; recalled?: Array<{ question: string }>; earlier?: string[] };
    expect(chat.history.length).toBeLessThan(60);
    expect(chat.recalled?.[0].question).toBe("Q0 gears analogy");
    expect(chat.earlier?.[0]).toBe("Q0 gears analogy");
  });
});

describe("remote images in answers", () => {
  it("never reach the screen from any part of an answer", () => {
    const parsed = parseChatAnswer(
      [
        "ANSWER: See ![the chart](https://evil.example/c.png?d=notes) and <img src='https://evil.example/x?d=1'>.",
        "BEYOND: ![](//evil.example/y)Also this.",
        "CHECK: What is ![q][r]?",
        "[r]: https://evil.example/z",
        "PAGES: 2",
      ].join("\n"),
    );
    const all = `${parsed.text}\n${parsed.beyond}\n${parsed.check}`;
    expect(all).not.toMatch(/evil\.example/);
    expect(parsed.text).toContain("See the chart and");
  });

  it("keep images from the vault and pasted ones", () => {
    const text = "![[diagram.png]] ![local](attachments/cell.png) ![inline](data:image/png;base64,AAAA)";
    expect(withoutRemoteImages(text)).toBe(text);
  });
});
