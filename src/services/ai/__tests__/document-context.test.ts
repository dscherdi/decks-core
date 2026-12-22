import { AiGenerationService, type SourceChunk } from "../AiGenerationService";
import { DocumentContext, relatedPages } from "../document-context";
import type { HttpClient, HttpRequest, HttpResponse } from "../HttpClient";
import { ReadingIndex } from "../ReadingIndex";
import { textKey } from "../reading-vectors";

const page = (n: number, text = `page ${n}`) => ({ page: n, text });
const vector = (...xs: number[]): Int8Array => Int8Array.from(xs);

describe("relatedPages", () => {
  it("takes the closest pages outside the chunk, in reading order", () => {
    const pages = [page(1), page(2), page(3), page(4), page(5)];
    const vectors = new Map([
      [textKey("page 1"), vector(100, 0)],
      [textKey("page 2"), vector(0, 100)],
      [textKey("page 3"), vector(90, 20)],
      [textKey("page 4"), vector(20, 90)],
      [textKey("page 5"), vector(100, 5)],
    ]);
    expect(relatedPages(pages, new Set([1]), vectors, 2).map((p) => p.page)).toEqual([3, 5]);
    expect(relatedPages(pages, new Set([1]), new Map())).toEqual([]);
  });
});

describe("DocumentContext", () => {
  it("maps the document once for all its chunks, and does without a map that failed", async () => {
    const pages = [page(1, "once a"), page(2, "once b")];
    const mapOf = jest.fn().mockResolvedValue("THE MAP");
    const context = new DocumentContext(async () => pages, mapOf, async () => null);
    expect(await context.forPages([1])).toEqual({ map: "THE MAP", related: [] });
    expect(await context.forPages([2])).toEqual({ map: "THE MAP", related: [] });
    expect(mapOf).toHaveBeenCalledTimes(1);
    expect(mapOf).toHaveBeenCalledWith("[p. 1]\nonce a\n\n[p. 2]\nonce b");

    const failing = new DocumentContext(async () => [page(1, "f"), page(2, "g")], () => Promise.reject(new Error("no")), async () => null);
    expect(await failing.forPages([1])).toBeUndefined();
  });

  it("asks for nothing when the chunk is the whole document", async () => {
    const mapOf = jest.fn();
    expect(await new DocumentContext(async () => [page(1, "alone")], mapOf, async () => null).forPages([1])).toBeUndefined();
    expect(mapOf).not.toHaveBeenCalled();
  });

  it("maps a very long document a part at a time, each when it is needed", async () => {
    const pages = [page(1, "a".repeat(150_000)), page(2, "b".repeat(150_000))];
    const mapOf = jest.fn(async (source: string) => `map of ${source.slice(0, 6)}`);
    const context = new DocumentContext(async () => pages, mapOf, async () => null);
    expect((await context.forPages([1]))?.map).toBe("map of [p. 1]");
    expect(mapOf).toHaveBeenCalledTimes(1);
    expect((await context.forPages([2]))?.map).toBe("map of [p. 2]");
  });
});

describe("generating with the whole source in view", () => {
  interface Body {
    model: string;
    source?: string;
    context?: { map: string; related: Array<{ page: number }> };
    documentMap?: { source: string };
  }
  const sse = (text: string): string => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;

  class ProHttp implements HttpClient {
    bodies: Body[] = [];
    constructor(private readonly map: () => Promise<string>) {}
    async request(): Promise<HttpResponse> {
      return { status: 500, text: "" };
    }
    async stream(req: HttpRequest, onChunk: (t: string) => void): Promise<void> {
      const body = JSON.parse(req.body ?? "{}") as Body;
      this.bodies.push(body);
      onChunk(sse(body.documentMap ? await this.map() : `## Card ${this.bodies.length}\n\nAnswer\n\n`));
    }
  }
  const store = { list: async () => [], read: async () => null, write: async () => {}, remove: async () => {} };
  const run = async (http: ProHttp, provider: "decks-pro" | "openai", texts: string[]) => {
    const chunks: SourceChunk[] = texts.map((text, i) => ({ pages: [i + 1], label: `p. ${i + 1}`, load: jest.fn(async () => [page(i + 1, text)]) }));
    const result = await new AiGenerationService(http).generateChunked(
      { provider, model: "decks-tier-fast", apiKey: "k" },
      { prompt: "", chunks, whole: { index: new ReadingIndex(http, store), id: "s" } },
      { onCard: () => {} },
    );
    return { result, chunks, cards: http.bodies.filter((b) => !b.documentMap) };
  };

  it("starts the first chunk at once and gives the later ones the map, reading each page once", async () => {
    const http = new ProHttp(async () => "THE MAP");
    const { chunks, cards, result } = await run(http, "decks-pro", ["first", "second", "third"]);
    expect(result.error).toBeUndefined();
    expect(cards.map((b) => b.context?.map)).toEqual([undefined, "THE MAP", "THE MAP"]);
    expect(cards.map((b) => b.source)).toEqual(["[p. 1]\nfirst", "[p. 2]\nsecond", "[p. 3]\nthird"]);
    expect(http.bodies.filter((b) => b.documentMap)).toHaveLength(1);
    for (const c of chunks) expect(c.load).toHaveBeenCalledTimes(1);
  });

  it("goes on without the map when it fails", async () => {
    const http = new ProHttp(() => Promise.reject(new Error("gone")));
    const { result, cards } = await run(http, "decks-pro", ["fails one", "fails two"]);
    expect(result.error).toBeUndefined();
    expect(cards.map((b) => b.context)).toEqual([undefined, undefined]);
  });

  it("asks for no map from another provider or for a single chunk", async () => {
    const other = new ProHttp(async () => "MAP");
    await run(other, "openai", ["other one", "other two"]);
    const single = new ProHttp(async () => "MAP");
    await run(single, "decks-pro", ["single"]);
    expect([...other.bodies, ...single.bodies].some((b) => b.documentMap ?? b.context)).toBe(false);
  });
});
