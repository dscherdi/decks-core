import type { HttpClient, HttpRequest } from "../HttpClient";
import type { ReadingUnit } from "../chat-reading";
import { EMBED_BATCH, ReadingIndex, parseEmbedReply } from "../ReadingIndex";
import { parseVectorFile, textKey, vectorFileName, type ReadingVectorStore } from "../reading-vectors";
import type { AiProviderConfig } from "../types";

const PRO: AiProviderConfig = { provider: "decks-pro", model: "decks-tier-fast", apiKey: "dk_x" };

class MemoryStore implements ReadingVectorStore {
  files = new Map<string, string>();
  async list(prefix: string) {
    return [...this.files.keys()].filter((n) => n.startsWith(prefix));
  }
  async read(name: string) {
    return this.files.get(name) ?? null;
  }
  async write(name: string, text: string) {
    this.files.set(name, text);
  }
  async remove(name: string) {
    this.files.delete(name);
  }
}

const b64 = (values: number[]): string => Buffer.from(Int8Array.from(values).buffer).toString("base64");
// A stand-in embedding: two numbers from the text's length and first letter.
const fakeVector = (text: string) => b64([text.length % 100, text.charCodeAt(0) % 100]);

function backend(opts: { space?: () => string; fail?: (call: number) => boolean; hang?: boolean } = {}) {
  const sent: Array<{ kind: string; texts: string[] }> = [];
  const http: HttpClient = {
    request: async (req: HttpRequest) => {
      const body = JSON.parse(String(req.body)) as { model: string; embed: { kind: string; texts: string[] } };
      expect(body.model).toBe("decks-embed");
      sent.push(body.embed);
      if (opts.hang) {
        await new Promise((_, reject) => req.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      if (opts.fail?.(sent.length)) return { status: 500, text: "{}", headers: {} };
      const content = JSON.stringify({
        space: opts.space?.() ?? "s1",
        dim: 2,
        vectors: body.embed.texts.map(fakeVector),
      });
      return { status: 200, text: JSON.stringify({ choices: [{ message: { content } }] }), headers: {} };
    },
  } as HttpClient;
  return { http, sent };
}

const pages = (count: number, word = "page"): ReadingUnit[] =>
  Array.from({ length: count }, (_, i) => ({
    sourceKey: "book",
    sourceTitle: "Book",
    n: i + 1,
    pdf: true,
    text: `${word} ${i + 1} ${"x".repeat(i)}`,
  }));

describe("parseEmbedReply", () => {
  it("accepts a reply with one vector per text", () => {
    expect(parseEmbedReply(JSON.stringify({ space: "s", dim: 2, vectors: ["AQI="] }), 1)?.space).toBe("s");
    expect(parseEmbedReply(JSON.stringify({ space: "s", dim: 2, vectors: ["AQI="] }), 2)).toBeNull();
    expect(parseEmbedReply("nope", 1)).toBeNull();
  });
});

describe("ReadingIndex", () => {
  it("embeds a source in batches, saves one file and reuses it", async () => {
    const { http, sent } = backend();
    const store = new MemoryStore();
    const index = new ReadingIndex(http, store);
    const units = pages(70);

    const vectors = await index.index(PRO, { id: "pdfhash", units, keepOthers: true });
    expect(sent.map((s) => s.texts.length)).toEqual([EMBED_BATCH, EMBED_BATCH, 70 - 2 * EMBED_BATCH]);
    expect(sent.every((s) => s.kind === "passage")).toBe(true);
    expect(vectors?.units.size).toBe(70);
    const file = parseVectorFile(store.files.get(vectorFileName("pdfhash", "s1")) ?? null);
    expect(Object.keys(file?.units ?? {})).toHaveLength(70);

    sent.length = 0;
    const again = await index.index(PRO, { id: "pdfhash", units, keepOthers: true });
    expect(sent).toHaveLength(0);
    expect(again?.units.get(textKey(units[3].text))).toEqual(vectors?.units.get(textKey(units[3].text)));
  });

  it("keeps only a note's current sections and a PDF's other pages", async () => {
    const { http } = backend();
    const store = new MemoryStore();
    const index = new ReadingIndex(http, store);
    await index.index(PRO, { id: "note", units: pages(5, "old"), keepOthers: false });
    await index.index(PRO, { id: "note", units: pages(3, "new"), keepOthers: false });
    expect(Object.keys(parseVectorFile(store.files.get(vectorFileName("note", "s1")) ?? null)?.units ?? {})).toHaveLength(3);

    await index.index(PRO, { id: "pdf", units: pages(5, "a"), keepOthers: true });
    await index.index(PRO, { id: "pdf", units: pages(3, "b"), keepOthers: true });
    expect(Object.keys(parseVectorFile(store.files.get(vectorFileName("pdf", "s1")) ?? null)?.units ?? {})).toHaveLength(8);
  });

  it("makes the file again when the backend's space changes", async () => {
    let space = "s1";
    const { http, sent } = backend({ space: () => space });
    const store = new MemoryStore();
    const units = pages(40);
    await new ReadingIndex(http, store).index(PRO, { id: "pdf", units, keepOthers: true });

    space = "s2";
    sent.length = 0;
    const vectors = await new ReadingIndex(http, store).index(PRO, { id: "pdf", units: [...units, ...pages(1, "extra")], keepOthers: true });
    expect(vectors?.space).toBe("s2");
    expect(vectors?.units.size).toBe(41);
    expect(sent.reduce((n, s) => n + s.texts.length, 0)).toBe(41);
    expect([...store.files.keys()]).toEqual([vectorFileName("pdf", "s2")]);
  });

  it("stops on a failed call and keeps what was saved", async () => {
    const { http } = backend({ fail: (call) => call === 2 });
    const store = new MemoryStore();
    const vectors = await new ReadingIndex(http, store).index(PRO, { id: "pdf", units: pages(70), keepOthers: true });
    expect(vectors?.units.size).toBeLessThan(70);
    expect(vectors?.units.size).toBeGreaterThan(0);
  });

  it("reads stored vectors only when every source has a file in one space", async () => {
    const { http } = backend();
    const store = new MemoryStore();
    const index = new ReadingIndex(http, store);
    await index.index(PRO, { id: "a", units: pages(2, "a"), keepOthers: true });
    expect(await index.stored(["a", "b"])).toBeNull();
    await index.index(PRO, { id: "b", units: pages(2, "b"), keepOthers: true });
    expect((await index.stored(["a", "b"]))?.units.size).toBe(4);
  });

  it("embeds a question, and gives up after the time limit", async () => {
    const { http, sent } = backend();
    const q = await new ReadingIndex(http, new MemoryStore()).query(PRO, "why?");
    expect(q?.space).toBe("s1");
    expect(q?.vector).toHaveLength(2);
    expect(sent[0]).toEqual({ kind: "query", texts: ["why?"] });

    const slow = backend({ hang: true });
    expect(await new ReadingIndex(slow.http, new MemoryStore()).query(PRO, "why?", 20)).toBeNull();
  });

  it("does nothing for other providers", async () => {
    const { http, sent } = backend();
    const index = new ReadingIndex(http, new MemoryStore());
    const openai: AiProviderConfig = { provider: "openai", model: "x", apiKey: "k" };
    expect(await index.index(openai, { id: "a", units: pages(3), keepOthers: true })).toBeNull();
    expect(await index.query(openai, "why?")).toBeNull();
    expect(sent).toHaveLength(0);
  });
});
