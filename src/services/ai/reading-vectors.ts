import type { ReadingUnit } from "./chat-reading";

/** One file per source in one vector space, kept beside the source PDFs. */
export const VECTORS_SUFFIX = ".vectors.json";

/** A source's vectors: one per unit, keyed by a hash of the unit's text. */
export interface ReadingVectorFile {
  space: string;
  dim: number;
  /** Unit key → int8 values, base64. */
  units: Record<string, string>;
  /** PDF page key → a vector of the page's text and image; empty when the page was checked and needs none. */
  pages?: Record<string, string>;
}

/** Decoded vectors by unit key, all in `space`. */
export interface ReadingVectors {
  space: string;
  units: Map<string, Int8Array>;
  /** Text-and-image vectors by page key. */
  pages?: Map<string, Int8Array>;
}

/** Where the vectors files live: the AI sources folder, by file name. */
export interface ReadingVectorStore {
  /** Names of the files in the folder that start with `prefix`. */
  list(prefix: string): Promise<string[]>;
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
}

function fnv(text: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** A stable 64-bit key for a text. */
export function textKey(text: string): string {
  return fnv(text, 0x811c9dc5) + fnv(text, 0x01000193);
}

/** A PDF page's key: its number and text, so new text (OCR) gives the page a new vector. */
export function pageKey(unit: { n: number; text: string }): string {
  return textKey(`${unit.n}\u0000${unit.text}`);
}

/** The file id of a source: a PDF's hash, otherwise a key derived from the source's own key. */
export function vectorFileId(source: { key: string; hash: string | null; kind: string }): string {
  return source.kind === "pdf" && source.hash ? source.hash : `n${textKey(source.key)}`;
}

export function vectorFileName(id: string, space: string): string {
  return `${id}.${space}${VECTORS_SUFFIX}`;
}

/** The file id a vectors file belongs to, or null for any other file. */
export function vectorFileIdOf(name: string): string | null {
  if (!name.endsWith(VECTORS_SUFFIX)) return null;
  const dot = name.indexOf(".");
  return dot > 0 ? name.slice(0, dot) : null;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_INDEX = new Map(Array.from(B64, (ch, i) => [ch, i]));

/** int8 values from the backend's base64. */
export function decodeVector(base64: string): Int8Array {
  const clean = base64.replace(/=+$/, "");
  const out = new Int8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const ch of clean) {
    const v = B64_INDEX.get(ch);
    if (v === undefined) throw new Error("invalid base64");
    value = (value << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = ((value >> bits) & 0xff) << 24 >> 24;
    }
  }
  return out;
}

export function vectorCosine(a: Int8Array, b: Int8Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

/** A stored file, or null when it is unreadable or holds another space. */
export function parseVectorFile(text: string | null, space?: string): ReadingVectorFile | null {
  if (!text) return null;
  try {
    const raw = JSON.parse(text) as Partial<ReadingVectorFile>;
    if (typeof raw.space !== "string" || typeof raw.dim !== "number" || !raw.units || typeof raw.units !== "object") {
      return null;
    }
    if (space !== undefined && raw.space !== space) return null;
    const pages = raw.pages && typeof raw.pages === "object" ? { pages: { ...raw.pages } } : {};
    return { space: raw.space, dim: raw.dim, units: { ...raw.units }, ...pages };
  } catch {
    return null;
  }
}

/** Unit indices by similarity to the question, or null when a unit with text has no vector. */
export function vectorOrder(
  query: Int8Array,
  units: readonly ReadingUnit[],
  vectors: ReadonlyMap<string, Int8Array>,
): number[] | null {
  const scored: Array<{ index: number; score: number }> = [];
  for (let index = 0; index < units.length; index++) {
    if (!units[index].text.trim()) {
      scored.push({ index, score: -2 });
      continue;
    }
    const v = vectors.get(textKey(units[index].text));
    if (!v || v.length !== query.length) return null;
    scored.push({ index, score: vectorCosine(query, v) });
  }
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map((s) => s.index);
}

/** Places taken by embeddings before the best keyword hit; measured in EMBEDDINGS_BAKEOFF.md. */
export const VECTOR_LEAD = 4;

/**
 * The reading order with embeddings: their top four, the best keyword hit when it
 * scored, the parts the last answer cited, then the rest by embeddings.
 */
export function fuseReadingOrder(
  byVector: readonly number[],
  byKeyword: ReadonlyArray<{ index: number; score: number }>,
  cited: readonly number[] = [],
): number[] {
  const order = byVector.slice(0, VECTOR_LEAD);
  const best = byKeyword[0];
  if (best && best.score > 0) order.push(best.index);
  order.push(...cited, ...byVector);
  return [...new Set(order)];
}

/** Units by page vectors; one without stands in with its text similarity shifted by the mean page − text gap.
 *  Null when no unit has a page vector. */
export function pageOrder(
  query: Int8Array,
  units: readonly ReadingUnit[],
  textVectors: ReadonlyMap<string, Int8Array>,
  pageVectors: ReadonlyMap<string, Int8Array>,
): number[] | null {
  const page: Array<number | null> = [];
  const text: Array<number | null> = [];
  let gap = 0;
  let both = 0;
  for (const u of units) {
    const p = u.pdf ? pageVectors.get(pageKey(u)) : undefined;
    const t = u.text.trim() ? textVectors.get(textKey(u.text)) : undefined;
    const ps = p && p.length === query.length ? vectorCosine(query, p) : null;
    const ts = t && t.length === query.length ? vectorCosine(query, t) : null;
    page.push(ps);
    text.push(ts);
    if (ps !== null && ts !== null) {
      gap += ps - ts;
      both++;
    }
  }
  if (!page.some((s) => s !== null)) return null;
  const shift = both > 0 ? gap / both : 0;
  return units
    .map((_, index) => ({ index, score: page[index] ?? (text[index] !== null ? text[index] + shift : -2) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((s) => s.index);
}

/** Reciprocal-rank fusion of orders over the same units. */
export function fuseOrders(orders: ReadonlyArray<readonly number[]>, k = 60): number[] {
  const score = new Map<number, number>();
  for (const order of orders) order.forEach((index, rank) => score.set(index, (score.get(index) ?? 0) + 1 / (k + rank + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([index]) => index);
}

/** The question's vector and the units' vectors, in one space. */
export interface ReadingVectorSet {
  query: Int8Array;
  units: ReadonlyMap<string, Int8Array>;
  pages?: ReadonlyMap<string, Int8Array>;
}

/** The embeddings' order: text vectors, fused with page vectors when any page has one; null if a part lacks a vector. */
export function vectorRanking(vectors: ReadingVectorSet, units: readonly ReadingUnit[]): number[] | null {
  const byText = vectorOrder(vectors.query, units, vectors.units);
  if (!byText) return null;
  const byPage = vectors.pages ? pageOrder(vectors.query, units, vectors.units, vectors.pages) : null;
  return byPage ? fuseOrders([byText, byPage]) : byText;
}
