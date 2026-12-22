import { pageMarker, type PageText } from "../pdf/pdf";
import { textKey, vectorCosine } from "./reading-vectors";

/** What a chunk is told about the rest of its document. */
export interface ChunkContext {
  /** The document in brief: its argument, notation, conditions and results. */
  map: string;
  /** The pages closest in meaning to the chunk's own. */
  related: PageText[];
}

/** Pages from elsewhere sent with a chunk. */
export const RELATED_PAGES = 3;
/** A longer document is mapped a part at a time; the backend's limit is above this. */
const MAP_PART_CHARS = 200_000;
/** Maps kept while the app runs, so another run over the same pages does not make one again. */
const MAX_KEPT_MAPS = 12;

const kept = new Map<string, Promise<string>>();

export function labelledPages(pages: readonly PageText[]): string {
  return pages.map((p) => `${pageMarker(p.page)}\n${p.text}`).join("\n\n");
}

/** The pages outside the chunk that are closest to any page in it, in reading order. */
export function relatedPages(
  pages: readonly PageText[],
  own: ReadonlySet<number>,
  vectors: ReadonlyMap<string, Int8Array>,
  count = RELATED_PAGES,
): PageText[] {
  const vectorOf = (p: PageText): Int8Array | undefined => vectors.get(textKey(p.text));
  const mine = pages.filter((p) => own.has(p.page)).flatMap((p) => vectorOf(p) ?? []);
  if (mine.length === 0) return [];
  return pages
    .flatMap((page) => {
      const v = own.has(page.page) ? undefined : vectorOf(page);
      return v ? [{ page, score: Math.max(...mine.map((m) => vectorCosine(m, v))) }] : [];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((x) => x.page)
    .sort((a, b) => a.page - b.page);
}

function mapParts(pages: readonly PageText[]): PageText[][] {
  const parts: PageText[][] = [[]];
  let size = 0;
  for (const page of pages) {
    if (size > 0 && size + page.text.length > MAP_PART_CHARS) {
      parts.push([]);
      size = 0;
    }
    parts[parts.length - 1].push(page);
    size += page.text.length;
  }
  return parts;
}

/** Reads a document once and tells each chunk what it needs of the rest. A part that fails is left out. */
export class DocumentContext {
  private pages: Promise<PageText[]> | null = null;
  private vectors: Promise<ReadonlyMap<string, Int8Array> | null> | null = null;

  constructor(
    private readonly read: () => Promise<PageText[]>,
    private readonly mapOf: (source: string) => Promise<string>,
    private readonly embed: (pages: PageText[]) => Promise<ReadonlyMap<string, Int8Array> | null>,
  ) {}

  async forPages(chunk: readonly number[]): Promise<ChunkContext | undefined> {
    const pages = await (this.pages ??= this.read());
    const own = new Set(chunk);
    if (pages.every((p) => own.has(p.page))) return undefined;
    const part = mapParts(pages).find((ps) => ps.some((p) => own.has(p.page))) ?? [];
    const [map, vectors] = await Promise.all([
      part.length > 0 ? this.map(labelledPages(part)).catch(() => "") : "",
      (this.vectors ??= this.embed(pages).catch(() => null)),
    ]);
    const related = vectors ? relatedPages(pages, own, vectors) : [];
    return map || related.length > 0 ? { map, related } : undefined;
  }

  private map(source: string): Promise<string> {
    const key = textKey(source);
    const found = kept.get(key);
    if (found) return found;
    const making = this.mapOf(source);
    kept.set(key, making);
    if (kept.size > MAX_KEPT_MAPS) kept.delete([...kept.keys()][0]);
    making.catch(() => kept.delete(key));
    return making;
  }
}
