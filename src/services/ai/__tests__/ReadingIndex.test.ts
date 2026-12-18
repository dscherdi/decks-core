import type { HttpClient, HttpRequest } from "../HttpClient";
import type { ReadingUnit } from "../chat-reading";
import { EMBED_BATCH, ReadingIndex, parseEmbedReply } from "../ReadingIndex";
import { MAX_PAGE_IMAGES, type PageDrawing, type PageImager } from "../page-images";
import { pageKey, parseVectorFile, textKey, vectorFileName, type ReadingVectorStore } from "../reading-vectors";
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

describe("page images", () => {
  type Embed = { kind: string; texts?: string[]; pages?: Array<{ text: string; image: { mimeType: string; dataBase64: string } }> };

  function pageBackend(opts: { failPages?: boolean; empty?: (text: string) => boolean } = {}) {
    const sent: Embed[] = [];
    const http: HttpClient = {
      request: async (req: HttpRequest) => {
        const embed = (JSON.parse(String(req.body)) as { embed: Embed }).embed;
        sent.push(embed);
        if (embed.kind === "page" && opts.failPages) return { status: 500, text: "{}", headers: {} };
        const vectors =
          embed.kind === "page"
            ? embed.pages!.map((p) => (opts.empty?.(p.text) ? "" : b64([9, p.text.length % 100])))
            : embed.texts!.map(fakeVector);
        const content = JSON.stringify({ space: "s1", dim: 2, vectors });
        return { status: 200, text: JSON.stringify({ choices: [{ message: { content } }] }), headers: {} };
      },
    } as HttpClient;
    return { http, sent, pageRequests: () => sent.filter((e) => e.kind === "page") };
  }

  function imagerFor(drawn: (n: number) => PageDrawing | null) {
    const checked: number[] = [];
    const rendered: number[] = [];
    const imager: PageImager = {
      drawing: async (n) => {
        checked.push(n);
        return drawn(n);
      },
      render: async (n) => {
        rendered.push(n);
        return { mimeType: "image/jpeg", dataBase64: `img${n}` };
      },
    };
    return { imager, checked, rendered };
  }

  // Long enough that no page is imaged for having little text.
  const textPages = (count: number, pdf = true): ReadingUnit[] =>
    Array.from({ length: count }, (_, i) => ({ sourceKey: "book", sourceTitle: "Book", n: i + 1, pdf, text: `${"word".repeat(60)} ${i + 1}` }));
  const plain: PageDrawing = { images: 0, paths: 10 };
  const figure: PageDrawing = { images: 0, paths: 150 };

  it("embeds pages with a drawing or an image together with it and marks the rest checked", async () => {
    const { http, pageRequests } = pageBackend();
    const store = new MemoryStore();
    const index = new ReadingIndex(http, store);
    const units = textPages(10);
    const { imager, rendered } = imagerFor((n) => (n === 3 || n === 7 ? figure : n === 9 ? { images: 1, paths: 0 } : plain));
    await index.index(PRO, { id: "book", units, keepOthers: true, pageImages: imager });

    expect(rendered).toEqual([3, 7, 9]);
    expect(pageRequests()).toHaveLength(1);
    expect(pageRequests()[0].pages!.map((p) => p.image.dataBase64)).toEqual(["img3", "img7", "img9"]);
    expect(pageRequests()[0].pages![0].text).toBe(units[2].text);
    const file = parseVectorFile(store.files.get(vectorFileName("book", "s1"))!)!;
    expect(Object.keys(file.pages!)).toHaveLength(10);
    expect(Object.values(file.pages!).filter((v) => v === "")).toHaveLength(7);
    const stored = await new ReadingIndex(http, store).stored(["book"]);
    expect([...stored!.pages!.keys()].sort()).toEqual([units[2], units[6], units[8]].map(pageKey).sort());
  });

  it("checks each page once: a second run renders and sends nothing", async () => {
    const { http, pageRequests } = pageBackend();
    const index = new ReadingIndex(http, new MemoryStore());
    const units = textPages(6);
    const first = imagerFor((n) => (n % 2 ? figure : plain));
    await index.index(PRO, { id: "book", units, keepOthers: true, pageImages: first.imager });
    const second = imagerFor(() => figure);
    await index.index(PRO, { id: "book", units, keepOthers: true, pageImages: second.imager });
    expect(second.checked).toEqual([]);
    expect(second.rendered).toEqual([]);
    expect(pageRequests()).toHaveLength(1);
  });

  it("sends four pages a request", async () => {
    const { http, pageRequests } = pageBackend();
    const index = new ReadingIndex(http, new MemoryStore());
    await index.index(PRO, { id: "book", units: textPages(10), keepOthers: true, pageImages: imagerFor(() => figure).imager });
    expect(pageRequests().map((e) => e.pages!.length)).toEqual([4, 4, 2]);
  });

  it("leaves a page the backend could not embed for the next run", async () => {
    const units = textPages(4);
    const { http } = pageBackend({ empty: (text) => text === units[1].text });
    const index = new ReadingIndex(http, new MemoryStore());
    await index.index(PRO, { id: "book", units, keepOthers: true, pageImages: imagerFor(() => figure).imager });
    const again = imagerFor(() => figure);
    await index.index(PRO, { id: "book", units, keepOthers: true, pageImages: again.imager });
    expect(again.rendered).toEqual([2]);
  });

  it("pauses pages after a failed request but keeps the text vectors", async () => {
    const { http, pageRequests } = pageBackend({ failPages: true });
    const index = new ReadingIndex(http, new MemoryStore());
    const units = textPages(3);
    const vectors = await index.index(PRO, { id: "book", units, keepOthers: true, pageImages: imagerFor(() => figure).imager });
    expect(vectors?.units.size).toBe(3);
    expect(vectors?.pages).toBeUndefined();
    const again = imagerFor(() => figure);
    await index.index(PRO, { id: "book", units, keepOthers: true, pageImages: again.imager });
    expect(again.checked).toEqual([]);
    expect(pageRequests()).toHaveLength(1);
  });

  it(`images at most ${MAX_PAGE_IMAGES} pages of a source and never a note's sections`, async () => {
    const { http, pageRequests } = pageBackend();
    const index = new ReadingIndex(http, new MemoryStore());
    await index.index(PRO, { id: "book", units: textPages(MAX_PAGE_IMAGES + 5), keepOthers: true, pageImages: imagerFor(() => figure).imager });
    expect(pageRequests().reduce((n, e) => n + e.pages!.length, 0)).toBe(MAX_PAGE_IMAGES);

    const note = imagerFor(() => figure);
    await index.index(PRO, { id: "note", units: textPages(3, false), keepOthers: false, pageImages: note.imager });
    expect(note.checked).toEqual([]);
  });
});
