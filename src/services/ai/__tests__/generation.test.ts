import type { HttpClient, HttpRequest } from "../HttpClient";
import { AiGenerationService } from "../AiGenerationService";
import { createProvider } from "../providers";
import { buildGenerationMessages, COVERED_MARKER, PRIOR_CARD_LIMIT } from "../generation-prompt";
import type { GeneratedCard } from "../generation-prompt";
import type { AiProviderConfig } from "../types";

const card = (front: string, back: string, notes = ""): GeneratedCard => ({
  front,
  back,
  notes,
});

const block = (front: string, back: string, notes?: string): string =>
  `## ${front}\n\n${back}\n\n${notes ? `---\n\n${notes}\n\n` : ""}`;

describe("buildGenerationMessages", () => {
  it("sends the round being refined and asks for its replacement, with or without a source", () => {
    const refining = [{ front: "What is the mean?", back: "The sum divided by the count, a measure of centre.", notes: "" }];
    for (const sourceContext of ["Mean and median.", undefined]) {
      const m = buildGenerationMessages({ prompt: "Shorter answers", sourceContext, refining });
      expect(m.priorAssistant).toContain("What is the mean?");
      expect(m.followupUser).toContain("Shorter answers");
      expect(m.followupUser).toContain("Rewrite the cards above");
      expect(m.followupUser).not.toContain("Continue generating");
    }
  });

  it("puts source notes in the static user message and the instruction in the trigger", () => {
    const { system, user, followupUser, priorAssistant } =
      buildGenerationMessages({
        prompt: "Make cards about France",
        sourceContext: "Paris is the capital.",
      });
    // Output contract: a heading per card, and sentence-case fronts.
    expect(system).toContain("## <the question or prompt, on one line>");
    expect(system).not.toContain("FRONT:");
    expect(system).toContain("normal sentence case");
    // Source notes live in the (static) first user message...
    expect(user).toContain("Paris is the capital.");
    expect(user).not.toContain("Make cards about France");
    // ...and the instruction rides the trailing trigger message.
    expect(followupUser).toContain("Make cards about France");
    // No prior cards on the first batch.
    expect(priorAssistant).toBeUndefined();
  });

  it("keeps the system + source-notes prefix byte-identical across batches (cache invariant)", () => {
    const base = {
      prompt: "Make cards about France",
      sourceContext: "Paris is the capital.",
    };
    const first = buildGenerationMessages({ ...base, generatedSoFar: [] });
    const next = buildGenerationMessages({
      ...base,
      generatedSoFar: [card("Q1", "A1", "n1")],
    });
    // The cached prefix must not change between batch 1 and batch N.
    expect(next.system).toBe(first.system);
    expect(next.user).toBe(first.user);
    // The only dynamic content is the trailing turn, which names what is covered.
    expect(first.followupUser).not.toContain("Already covered");
    expect(next.followupUser).toContain("Already covered — do not repeat these:\n- Q1");
    expect(next.followupUser?.endsWith(first.followupUser ?? "")).toBe(true);
    expect(next.priorAssistant).toBeUndefined();
  });

  it("names only the newest prior cards, by front, so the input stops growing", () => {
    const prior = Array.from({ length: PRIOR_CARD_LIMIT + 15 }, (_, i) => card(`Front ${i}`, "x".repeat(500)));
    prior.push(card(`Long ${"y".repeat(400)}`, "b"));
    const { followupUser } = buildGenerationMessages({ prompt: "", sourceContext: "notes", generatedSoFar: prior });
    expect(followupUser).not.toContain("- Front 15\n");
    expect(followupUser).toContain("- Front 16\n");
    expect(followupUser).not.toContain("xxx");
    expect(followupUser).toContain(`- Long ${"y".repeat(194)}…\n`);
  });

  it("degrades to a single user message when there is no source material", () => {
    const { user, followupUser } = buildGenerationMessages({ prompt: "go" });
    expect(user).toBe("go");
    expect(followupUser).toBeUndefined();
  });
});

describe("generation message wire shape", () => {
  const notesReq = {
    prompt: "Make cards about France",
    sourceContext: "Paris is the capital.",
  };

  it("OpenAI emits separate messages and never coalesces (preserves cache prefix)", async () => {
    const withCards = new StreamHttp([]);
    const withoutCards = new StreamHttp([]);
    const provider = (http: StreamHttp) => createProvider(config, http);

    await provider(withoutCards).completeStream!(
      { ...buildGenerationMessages(notesReq), json: false },
      () => {},
    );
    await provider(withCards).completeStream!(
      {
        ...buildGenerationMessages({
          ...notesReq,
          generatedSoFar: [card("Q1", "A1")],
        }),
        json: false,
      },
      () => {},
    );

    const noCards = JSON.parse(withoutCards.requests[0].body ?? "{}");
    const cards = JSON.parse(withCards.requests[0].body ?? "{}");
    // Every batch: system, user(notes), user(covered + trigger).
    for (const body of [noCards, cards]) {
      expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user", "user"]);
    }
    // The cached prefix (messages 0 and 1) is byte-identical across batches.
    expect(cards.messages[0]).toEqual(noCards.messages[0]);
    expect(cards.messages[1]).toEqual(noCards.messages[1]);
  });

  it("Claude coalesces adjacent user turns (no consecutive same-role messages)", async () => {
    const batch1 = new StreamHttp([]);
    const batchN = new StreamHttp([]);
    const claude = (http: StreamHttp) =>
      createProvider(
        { provider: "claude", model: "claude-3-5-haiku-latest", apiKey: "k" },
        http,
      );

    await claude(batch1).completeStream!(
      { ...buildGenerationMessages(notesReq), json: false },
      () => {},
    );
    await claude(batchN).completeStream!(
      {
        ...buildGenerationMessages({
          ...notesReq,
          generatedSoFar: [card("Q1", "A1")],
        }),
        json: false,
      },
      () => {},
    );

    const b1 = JSON.parse(batch1.requests[0].body ?? "{}");
    const bn = JSON.parse(batchN.requests[0].body ?? "{}");
    // Batch 1: the two user turns merge into one.
    expect(b1.messages.map((m: { role: string }) => m.role)).toEqual(["user"]);
    expect(b1.messages[0].content).toContain("Paris is the capital.");
    expect(b1.messages[0].content).toContain("Make cards about France");
    // Batch N merges the same way, the covered list included.
    expect(bn.messages.map((m: { role: string }) => m.role)).toEqual(["user"]);
    expect(bn.messages[0].content).toContain("- Q1");
    // No two consecutive same-role messages.
    const roles = bn.messages.map((m: { role: string }) => m.role);
    expect(roles.some((r: string, i: number) => r === roles[i + 1])).toBe(false);
  });
});

// A mock transport that streams the given SSE text in arbitrary chunks.
class StreamHttp implements HttpClient {
  public requests: HttpRequest[] = [];
  constructor(private readonly chunks: string[]) {}
  async request(req: HttpRequest): Promise<never> {
    this.requests.push(req);
    throw new Error("request() should not be called in streaming test");
  }
  async stream(req: HttpRequest, onChunk: (t: string) => void): Promise<void> {
    this.requests.push(req);
    for (const c of this.chunks) onChunk(c);
  }
}

const config: AiProviderConfig = {
  provider: "openai",
  model: "gpt-4o-mini",
  apiKey: "sk-test",
};

describe("Decks Pro server-side prompt", () => {
  it("sends a raw payload (source/prompt/generatedSoFar) with no messages", async () => {
    const http = new StreamHttp([]);
    const service = new AiGenerationService(http);
    await service.generateStream(
      { provider: "decks-pro", model: "decks-tier-fast", apiKey: "k" },
      {
        prompt: "go",
        sourceContext: "Paris is the capital.",
        generatedSoFar: [card("Q1", "A1")],
        category: "stem",
      },
      { onCard: () => {} },
    );
    const body = JSON.parse(http.requests[0].body ?? "{}");
    // No assembled prompt is sent — the server builds it.
    expect(body.messages).toBeUndefined();
    expect(body.system).toBeUndefined();
    expect(body.source).toBe("Paris is the capital.");
    expect(body.prompt).toBe("go");
    expect(body.generatedSoFar).toEqual([{ front: "Q1", back: "A1", notes: "" }]);
    expect(body.category).toBe("stem");
    expect(body.format).toBe("markdown");
    expect(body.stream).toBe(true);
  });

  it("forwards the round being refined", async () => {
    const http = new StreamHttp([]);
    await new AiGenerationService(http).generateStream(
      { provider: "decks-pro", model: "decks-tier-fast", apiKey: "k" },
      { prompt: "Shorter", refining: [card("Q1", "A long answer")] },
      { onCard: () => {} },
    );
    const body = JSON.parse(http.requests[0].body ?? "{}");
    expect(body.refining).toEqual([{ front: "Q1", back: "A long answer", notes: "" }]);
  });

  it("BYO providers still send an assembled messages array", async () => {
    const http = new StreamHttp([]);
    const service = new AiGenerationService(http);
    await service.generateStream(
      { provider: "openai", model: "gpt-4o-mini", apiKey: "sk" },
      { prompt: "go", sourceContext: "Paris is the capital." },
      { onCard: () => {} },
    );
    const body = JSON.parse(http.requests[0].body ?? "{}");
    expect(Array.isArray(body.messages)).toBe(true);
    expect(body.source).toBeUndefined();
  });
});

describe("provider completeStream (SSE parsing)", () => {
  it("OpenAI: extracts choices[].delta.content across chunks", async () => {
    const sse =
      'data: {"choices":[{"delta":{"content":"FRONT: Q"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"\\nBACK: A"}}]}\n\n' +
      "data: [DONE]\n\n";
    // Split the SSE mid-line to exercise buffering.
    const http = new StreamHttp([sse.slice(0, 25), sse.slice(25)]);
    const provider = createProvider(config, http);
    let out = "";
    await provider.completeStream!(
      { system: "s", user: "u", json: false },
      (d) => {
        out += d;
      },
    );
    expect(out).toBe("FRONT: Q\nBACK: A");
    const body = JSON.parse(http.requests[0].body ?? "{}");
    expect(body.stream).toBe(true);
    expect(body.response_format).toBeUndefined();
  });

  it("Gemini: uses streamGenerateContent?alt=sse and parses candidates", async () => {
    const sse =
      'data: {"candidates":[{"content":{"parts":[{"text":"FRONT: Q\\n"}]}}]}\n\n' +
      'data: {"candidates":[{"content":{"parts":[{"text":"BACK: A"}]}}]}\n\n';
    const http = new StreamHttp([sse]);
    const provider = createProvider(
      { provider: "gemini", model: "gemini-2.0-flash", apiKey: "k" },
      http,
    );
    let out = "";
    await provider.completeStream!(
      { system: "s", user: "u", json: false },
      (d) => {
        out += d;
      },
    );
    expect(out).toBe("FRONT: Q\nBACK: A");
    expect(http.requests[0].url).toContain(":streamGenerateContent");
    expect(http.requests[0].url).toContain("alt=sse");
  });

  it("Claude: parses content_block_delta text_delta events", async () => {
    const sse =
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"FRONT: Q"}}\n\n' +
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"\\nBACK: A"}}\n\n' +
      'data: {"type":"message_stop"}\n\n';
    const http = new StreamHttp([sse]);
    const provider = createProvider(
      { provider: "claude", model: "claude-3-5-haiku-latest", apiKey: "k" },
      http,
    );
    let out = "";
    await provider.completeStream!(
      { system: "s", user: "u", json: false },
      (d) => {
        out += d;
      },
    );
    expect(out).toBe("FRONT: Q\nBACK: A");
  });

  it("reports finish_reason 'length', normalized across providers", async () => {
    const openaiSse =
      'data: {"choices":[{"delta":{"content":"x"},"finish_reason":null}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n' +
      "data: [DONE]\n\n";
    const oa = await createProvider(
      config,
      new StreamHttp([openaiSse]),
    ).completeStream!({ system: "s", user: "u", json: false }, () => {});
    expect(oa.finishReason).toBe("length");

    const claudeSse =
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\n';
    const cl = await createProvider(
      { provider: "claude", model: "m", apiKey: "k" },
      new StreamHttp([claudeSse]),
    ).completeStream!({ system: "s", user: "u", json: false }, () => {});
    expect(cl.finishReason).toBe("length");

    const geminiSse =
      'data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"MAX_TOKENS"}]}\n\n';
    const gm = await createProvider(
      { provider: "gemini", model: "m", apiKey: "k" },
      new StreamHttp([geminiSse]),
    ).completeStream!({ system: "s", user: "u", json: false }, () => {});
    expect(gm.finishReason).toBe("length");
  });
});

describe("AiGenerationService", () => {
  it("streams cards and reports completed + partial via handlers", async () => {
    const sse =
      'data: {"choices":[{"delta":{"content":"## Q1\\n\\nA1\\n\\n"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"## Q2\\n\\nA2\\n"}}]}\n\n' +
      "data: [DONE]\n\n";
    const http = new StreamHttp([sse]);
    const service = new AiGenerationService(http);
    const emitted: GeneratedCard[] = [];
    const result = await service.generateStream(
      config,
      { prompt: "go" },
      { onCard: (c) => emitted.push(c) },
    );
    expect(result.cards).toEqual([card("Q1", "A1"), card("Q2", "A2")]);
    expect(emitted).toEqual(result.cards);
  });

  it("flags a cut-off reply, keeping its last card when that has a front and a back", async () => {
    const sse =
      'data: {"choices":[{"delta":{"content":"## Q1\\n\\nA1\\n\\n## Q2\\n\\nA2 (cut"},"finish_reason":null}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n' +
      "data: [DONE]\n\n";
    const service = new AiGenerationService(new StreamHttp([sse]));
    const result = await service.generateStream(
      config,
      { prompt: "go" },
      { onCard: () => {} },
    );
    expect(result.truncated).toBe(true);
    expect(result.cards).toEqual([card("Q1", "A1"), card("Q2", "A2 (cut")]);
  });

  it("drops the last card when the reply stopped before its answer or inside a formula", async () => {
    for (const tail of ["## Q2", "## Q2\n\n", "## Q2\n\nThe sum\n$$\n\\sum_{i=1", "## Q2\n\n```python\nx = 1"]) {
      const sse =
        `data: ${JSON.stringify({ choices: [{ delta: { content: `## Q1\n\nA1\n\n${tail}` } }] })}\n\n` +
        'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n';
      const result = await new AiGenerationService(new StreamHttp([sse])).generateStream(config, { prompt: "go" }, { onCard: () => {} });
      expect(result.cards).toEqual([card("Q1", "A1")]);
    }
  });

  it("keeps a usable last card when the connection breaks, and still reports the failure", async () => {
    const http: HttpClient = {
      async request() {
        throw new Error("not retried");
      },
      async stream(_req, onChunk) {
        onChunk(`data: ${JSON.stringify({ choices: [{ delta: { content: "## Q1\n\nA1\n\n## Q2\n\nA2" } }] })}\n\n`);
        throw new Error("gone");
      },
    };
    const seen: string[] = [];
    await expect(
      new AiGenerationService(http).generateStream(config, { prompt: "go" }, { onCard: (c) => seen.push(c.front) }),
    ).rejects.toMatchObject({ code: "network_error" });
    expect(seen).toEqual(["Q1", "Q2"]);
  });

  it("falls back to non-streaming complete() when streaming fails before any card", async () => {
    const raw = block("Q", "A", "n");
    const http: HttpClient = {
      async request() {
        return { status: 200, text: raw };
      },
      async stream() {
        throw new Error("CORS blocked");
      },
    };
    // Force OpenAI to parse the full body as a single message content.
    const completeHttp: HttpClient = {
      async request() {
        return {
          status: 200,
          text: JSON.stringify({
            choices: [{ message: { content: raw } }],
          }),
        };
      },
      async stream() {
        throw new Error("CORS blocked");
      },
    };
    const service = new AiGenerationService(completeHttp);
    const result = await service.generateStream(config, { prompt: "go" }, {
      onCard: () => {},
    });
    expect(result.cards).toEqual([card("Q", "A", "n")]);
    void http;
  });

  it("throws missing_key for hosted providers without a key", async () => {
    const service = new AiGenerationService(new StreamHttp([]));
    await expect(
      service.generateStream(
        { provider: "openai", model: "gpt-4o-mini" },
        { prompt: "go" },
        { onCard: () => {} },
      ),
    ).rejects.toMatchObject({ code: "missing_key" });
  });

  it("returns the partial cards + debug when the stream is aborted (Stop)", async () => {
    const controller = new AbortController();
    const cardSse =
      'data: {"choices":[{"delta":{"content":"## Q1\\n\\nA1\\n\\n## Q2\\n\\nA2"}}]}\n\n';
    const http: HttpClient = {
      async request() {
        return { status: 200, text: "{}" };
      },
      async stream(_req, onChunk) {
        onChunk(cardSse); // one card and the start of a second stream in...
        controller.abort(); // ...then the user clicks Stop
        throw new Error("aborted");
      },
    };
    const service = new AiGenerationService(http);
    const emitted: GeneratedCard[] = [];
    const result = await service.generateStream(
      config,
      { prompt: "go", debug: true },
      { onCard: (c) => emitted.push(c) },
      controller.signal,
    );
    expect(result.cards).toEqual([card("Q1", "A1"), card("Q2", "A2")]);
    expect(emitted).toEqual(result.cards);
    expect(result.debug).toBeTruthy();
    expect(result.debug?.provider).toBe("openai");
    expect(result.debug?.raw).toContain("## Q1");
  });
});

describe("the source-covered marker", () => {
  it("ends the run as covered, through the service", async () => {
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: `${block("Q1", "A1")}${COVERED_MARKER}\n` } }] })}\n\n`;
    const result = await new AiGenerationService(new StreamHttp([sse])).generateStream(config, { prompt: "go" }, { onCard: () => {} });
    expect(result).toMatchObject({ covered: true, cards: [card("Q1", "A1")] });
  });
});
