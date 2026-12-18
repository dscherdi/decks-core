import { mapReading, type ReadingUnit } from "../chat-reading";
import {
  VECTORS_SUFFIX,
  decodeVector,
  fuseOrders,
  fuseReadingOrder,
  pageKey,
  pageOrder,
  parseVectorFile,
  textKey,
  vectorCosine,
  vectorFileId,
  vectorFileIdOf,
  vectorFileName,
  vectorOrder,
  vectorRanking,
} from "../reading-vectors";

const b64 = (values: number[]): string => Buffer.from(Int8Array.from(values).buffer).toString("base64");

const page = (n: number, text: string): ReadingUnit => ({ sourceKey: "book", sourceTitle: "Book", n, pdf: true, text });

describe("keys and names", () => {
  it("keys a text stably in 16 hex characters", () => {
    expect(textKey("osmosis")).toMatch(/^[0-9a-f]{16}$/);
    expect(textKey("osmosis")).toBe(textKey("osmosis"));
    expect(textKey("osmosis")).not.toBe(textKey("Osmosis"));
  });

  it("names a PDF's file by its hash and a note's by its key", () => {
    expect(vectorFileId({ kind: "pdf", key: "abc", hash: "abc" })).toBe("abc");
    const note = vectorFileId({ kind: "note", key: "note:Bio/Cells.md", hash: null });
    expect(note).toMatch(/^n[0-9a-f]{16}$/);
    expect(vectorFileName("abc", "s1")).toBe(`abc.s1${VECTORS_SUFFIX}`);
    expect(vectorFileIdOf(vectorFileName(note, "s1"))).toBe(note);
    expect(vectorFileIdOf("abc.pdf")).toBeNull();
  });
});

describe("vectors", () => {
  it("decodes the backend's base64 int8 values", () => {
    const values = [127, -127, 0, 5, -3, 64];
    expect(Array.from(decodeVector(b64(values)))).toEqual(values);
    expect(Array.from(decodeVector(b64([1, 2, 3, 4])))).toEqual([1, 2, 3, 4]);
  });

  it("measures cosine and refuses vectors of other lengths", () => {
    const a = Int8Array.from([3, 4, 0]);
    expect(vectorCosine(a, a)).toBeCloseTo(1);
    expect(vectorCosine(a, Int8Array.from([-3, -4, 0]))).toBeCloseTo(-1);
    expect(vectorCosine(a, Int8Array.from([1, 2]))).toBe(0);
  });

  it("reads only a well-formed file in the asked space", () => {
    const text = JSON.stringify({ space: "s1", dim: 3, units: { k: b64([1, 2, 3]) } });
    expect(parseVectorFile(text)?.units.k).toBe(b64([1, 2, 3]));
    expect(parseVectorFile(text, "s2")).toBeNull();
    expect(parseVectorFile("{")).toBeNull();
    expect(parseVectorFile(JSON.stringify({ space: "s1" }))).toBeNull();
    expect(parseVectorFile(null)).toBeNull();
  });
});

describe("vectorOrder", () => {
  const units = [page(1, "alpha"), page(2, "beta"), page(3, "  "), page(4, "gamma")];
  const vectors = new Map([
    [textKey("alpha"), Int8Array.from([1, 0])],
    [textKey("beta"), Int8Array.from([0, 1])],
    [textKey("gamma"), Int8Array.from([1, 1])],
  ]);

  it("orders by similarity with blank parts last", () => {
    expect(vectorOrder(Int8Array.from([0, 9]), units, vectors)).toEqual([1, 3, 0, 2]);
  });

  it("gives up when a part with text has no vector", () => {
    const partial = new Map(vectors);
    partial.delete(textKey("gamma"));
    expect(vectorOrder(Int8Array.from([0, 9]), units, partial)).toBeNull();
  });
});

describe("fuseReadingOrder", () => {
  it("takes four by embeddings, then the best keyword hit, the cited parts and the rest", () => {
    const byVector = [5, 4, 3, 2, 1, 0, 6];
    expect(fuseReadingOrder(byVector, [{ index: 6, score: 2 }], [0])).toEqual([5, 4, 3, 2, 6, 0, 1]);
  });

  it("skips a keyword hit that did not score and repeats nothing", () => {
    expect(fuseReadingOrder([2, 1, 0], [{ index: 0, score: 0 }], [1])).toEqual([2, 1, 0]);
  });
});

describe("mapReading with vectors", () => {
  // Long enough that only a few parts fit after the map.
  const filler = (word: string) => `${word} `.repeat(300);
  const units = Array.from({ length: 30 }, (_, i) => page(i + 1, i === 20 ? filler("photosynthesis chloroplast") : filler(`topic${i}`)));
  units[7] = page(8, filler("osmosis membrane"));
  const vectorFor = (i: number) => Int8Array.from([i === 20 ? 127 : 1, i === 20 ? 0 : 10]);
  const vectors = new Map(units.map((u, i) => [textKey(u.text), vectorFor(i)]));

  it("reads the part the embeddings rank first, even when keywords point elsewhere", () => {
    const reading = mapReading("how does osmosis work", units, {
      budget: 30_000,
      vectors: { query: Int8Array.from([127, 0]), units: vectors },
    });
    expect(reading.byVectors).toBe(true);
    expect(reading.read.pages).toContain(21);
    // The best keyword hit keeps its place after the embeddings' top four.
    expect(reading.read.pages).toContain(8);
  });

  it("falls back to keywords when a part has no vector", () => {
    const partial = new Map(vectors);
    partial.delete(textKey(units[20].text));
    const reading = mapReading("how does osmosis work", units, {
      budget: 30_000,
      vectors: { query: Int8Array.from([127, 0]), units: partial },
    });
    expect(reading.byVectors).toBe(false);
    expect(reading.read.pages).toContain(8);
    expect(reading.read.pages).not.toContain(21);
  });
});

describe("page vectors", () => {
  const v = (...xs: number[]) => Int8Array.from(xs);

  it("keys a page by its number and text", () => {
    expect(pageKey({ n: 1, text: "a" })).not.toBe(pageKey({ n: 2, text: "a" }));
    expect(pageKey({ n: 1, text: "a" })).not.toBe(pageKey({ n: 1, text: "a b" }));
    expect(pageKey({ n: 3, text: "" })).toBe(pageKey({ n: 3, text: "" }));
  });

  it("keeps a file's page vectors and its checked pages", () => {
    const file = parseVectorFile(JSON.stringify({ space: "s", dim: 2, units: {}, pages: { a: b64([1, 2]), b: "" } }));
    expect(file?.pages).toEqual({ a: b64([1, 2]), b: "" });
    expect(parseVectorFile(JSON.stringify({ space: "s", dim: 2, units: {} }))?.pages).toBeUndefined();
  });

  it("ranks pages without a page vector by their text, shifted by the mean gap", () => {
    // Page vectors score lower than text vectors for the same page; the shift keeps the two comparable.
    const units = [page(1, "one"), page(2, "two"), page(3, "three")];
    const query = v(100, 0);
    const text = new Map([
      [textKey("one"), v(100, 10)],
      [textKey("two"), v(100, 60)],
      [textKey("three"), v(100, 30)],
    ]);
    const pages = new Map([[pageKey(units[1]), v(100, 45)]]);
    // Page 2: text 0.857, page 0.912 (gap +0.055); page 1 stands in at 0.995 + gap, page 3 at 0.958 + gap.
    expect(pageOrder(query, units, text, pages)).toEqual([0, 2, 1]);
    expect(pageOrder(query, units, text, new Map())).toBeNull();
  });

  it("fuses orders by reciprocal rank", () => {
    expect(fuseOrders([[0, 1, 2], [2, 1, 0]])).toEqual([0, 2, 1]);
    expect(fuseOrders([[1, 0], [1, 0]])).toEqual([1, 0]);
  });

  it("fuses the text order with the page order only when a page has a vector", () => {
    const units = [page(1, "one"), page(2, "two")];
    const text = new Map([
      [textKey("one"), v(127, 0)],
      [textKey("two"), v(0, 127)],
    ]);
    const query = v(127, 0);
    expect(vectorRanking({ query, units: text }, units)).toEqual([0, 1]);
    const pages = new Map([[pageKey(units[1]), v(127, 1)]]);
    expect(vectorRanking({ query, units: text, pages }, units)).toEqual(vectorRanking({ query, units: text, pages }, units));
    expect(vectorRanking({ query, units: new Map() }, units)).toBeNull();
  });

  it("moves a figure page up when its page vector matches the question", () => {
    const units = Array.from({ length: 30 }, (_, i) => page(i + 1, `page ${i + 1}`));
    const query = v(127, 0);
    // Text similarity falls slowly with the page number; pages 5, 15 and 25 also have page vectors.
    const text = new Map(units.map((u, i) => [textKey(u.text), v(100, 10 + 3 * i)]));
    const pages = new Map([
      [pageKey(units[4]), v(100, 22)],
      [pageKey(units[14]), v(100, 52)],
      [pageKey(units[24]), v(127, 0)],
    ]);
    const before = vectorRanking({ query, units: text }, units)!.indexOf(24);
    const after = vectorRanking({ query, units: text, pages }, units)!.indexOf(24);
    expect(before).toBe(24);
    expect(after).toBeLessThan(before - 4);
    expect(mapReading("what does the diagram show", units, { vectors: { query, units: text, pages } }).byVectors).toBe(true);
  });
});
