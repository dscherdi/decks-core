import type { ILogger } from "../../database/DatabaseService.interface";
import type { HttpClient } from "./HttpClient";
import type { ReadingUnit } from "./chat-reading";
import { DECKS_EMBED } from "./models";
import { createProvider } from "./providers";
import { MAX_PAGE_IMAGES, wantsPageImage, type PageImager } from "./page-images";
import {
  decodeVector,
  pageKey,
  parseVectorFile,
  textKey,
  vectorFileIdOf,
  vectorFileName,
  type ReadingVectorFile,
  type ReadingVectorStore,
  type ReadingVectors,
} from "./reading-vectors";
import type { AiProviderConfig, RefactorImage } from "./types";

/** Parts per embedding request, and requests in flight while indexing. */
export const EMBED_BATCH = 32;
const EMBED_CONCURRENCY = 3;
/** A question waits this long for its vector before chat ranks by keywords. */
export const QUERY_EMBED_TIMEOUT_MS = 3_000;
/** The backend's limit per text. */
const MAX_EMBED_CHARS = 8_000;
/** Pages per page-embedding request (the backend's limit is 8). */
const PAGE_BATCH = 4;
/** After a failed page request, pages wait this long before the next try. */
const PAGE_RETRY_MS = 10 * 60_000;

export interface EmbedReply {
  space: string;
  dim: number;
  vectors: string[];
}

/** The backend's reply, or null when it is not one. */
export function parseEmbedReply(raw: string, count: number): EmbedReply | null {
  try {
    const r = JSON.parse(raw) as Partial<EmbedReply>;
    if (typeof r.space !== "string" || typeof r.dim !== "number" || !Array.isArray(r.vectors)) return null;
    if (r.vectors.length !== count || !r.vectors.every((v) => typeof v === "string")) return null;
    return { space: r.space, dim: r.dim, vectors: r.vectors };
  } catch {
    return null;
  }
}

function decodeFile(file: ReadingVectorFile): ReadingVectors {
  const units = new Map<string, Int8Array>();
  for (const [key, b64] of Object.entries(file.units)) units.set(key, decodeVector(b64));
  const pages = new Map<string, Int8Array>();
  for (const [key, b64] of Object.entries(file.pages ?? {})) if (b64) pages.set(key, decodeVector(b64));
  return { space: file.space, units, ...(pages.size > 0 ? { pages } : {}) };
}

/** One source to index: its file id and the parts chat reads. */
export interface IndexedSource {
  id: string;
  units: readonly ReadingUnit[];
  /** Keep vectors of parts no longer listed (a PDF's other pages); a note keeps only its current sections. */
  keepOthers: boolean;
  /** A PDF's pages, to embed the ones with figures or little text together with their image. */
  pageImages?: PageImager;
}

/** Embeddings for chat over long sources, made by the backend and kept per source as files. */
export class ReadingIndex {
  private space: string | null = null;
  private readonly indexing = new Map<string, Promise<ReadingVectors | null>>();
  /** Decoded vectors by file id, so a question does not read the files again. */
  private readonly memory = new Map<string, ReadingVectors>();
  /** The last question's vector, so ranking sources and earlier exchanges embeds it once. */
  private lastQuery: { question: string; space: string; vector: Int8Array } | null = null;
  private pagesPausedUntil = 0;

  constructor(
    private readonly http: HttpClient,
    private readonly store: ReadingVectorStore,
    private readonly logger?: ILogger,
  ) {}

  /** Only the hosted provider embeds. */
  static supports(config: AiProviderConfig): boolean {
    return config.provider === "decks-pro";
  }

  private async embed(
    config: AiProviderConfig,
    kind: "passage" | "query",
    texts: string[],
    signal?: AbortSignal,
  ): Promise<EmbedReply> {
    const provider = createProvider({ ...config, model: DECKS_EMBED }, this.http);
    const raw = await provider.complete({ system: "", user: "", rawEmbed: { kind, texts }, json: false, signal });
    const reply = parseEmbedReply(raw, texts.length);
    if (!reply) throw new Error("unreadable embedding reply");
    this.space = reply.space;
    return reply;
  }

  private async embedPages(
    config: AiProviderConfig,
    pages: Array<{ text: string; image: RefactorImage }>,
    signal?: AbortSignal,
  ): Promise<EmbedReply> {
    const provider = createProvider({ ...config, model: DECKS_EMBED }, this.http);
    const raw = await provider.complete({ system: "", user: "", rawEmbed: { kind: "page", pages }, json: false, signal });
    const reply = parseEmbedReply(raw, pages.length);
    if (!reply) throw new Error("unreadable embedding reply");
    return reply;
  }

  /** A source's stored file: the one in the newest known space, else any readable one. */
  private async load(id: string): Promise<{ name: string; file: ReadingVectorFile } | null> {
    const names = (await this.store.list(`${id}.`).catch(() => [])).filter((n) => vectorFileIdOf(n) === id);
    let fallback: { name: string; file: ReadingVectorFile } | null = null;
    for (const name of names) {
      const file = parseVectorFile(await this.store.read(name).catch(() => null));
      if (!file) continue;
      if (file.space === this.space) return { name, file };
      fallback ??= { name, file };
    }
    return fallback;
  }

  /** The stored vectors of these sources, when every one has a file in one space. */
  async stored(ids: readonly string[]): Promise<ReadingVectors | null> {
    const units = new Map<string, Int8Array>();
    const pages = new Map<string, Int8Array>();
    let space: string | null = null;
    for (const id of ids) {
      let vectors = this.memory.get(id);
      if (!vectors || (this.space !== null && vectors.space !== this.space)) {
        const found = await this.load(id);
        if (!found) return null;
        vectors = decodeFile(found.file);
        this.memory.set(id, vectors);
      }
      if (space !== null && vectors.space !== space) return null;
      space = vectors.space;
      for (const [key, v] of vectors.units) units.set(key, v);
      for (const [key, v] of vectors.pages ?? []) pages.set(key, v);
    }
    return space === null ? null : { space, units, ...(pages.size > 0 ? { pages } : {}) };
  }

  /** Embed the parts that have no vector yet, saving the file as batches finish. Null when nothing could be stored. */
  index(config: AiProviderConfig, source: IndexedSource, signal?: AbortSignal): Promise<ReadingVectors | null> {
    if (!ReadingIndex.supports(config)) return Promise.resolve(null);
    const running = this.indexing.get(source.id);
    if (running) return running;
    const job = this.run(config, source, signal).finally(() => this.indexing.delete(source.id));
    this.indexing.set(source.id, job);
    return job;
  }

  private async run(config: AiProviderConfig, source: IndexedSource, signal?: AbortSignal): Promise<ReadingVectors | null> {
    const found = await this.load(source.id);
    let file: ReadingVectorFile | null = found?.file ?? null;
    let fileName = found?.name ?? null;
    const staleNames = new Set<string>();
    // A file in an older vector space is made again in the current one.
    if (file && fileName && this.space !== null && file.space !== this.space) {
      staleNames.add(fileName);
      file = null;
      fileName = null;
    }

    const wanted = new Map<string, string>();
    for (const u of source.units) if (u.text.trim()) wanted.set(textKey(u.text), u.text);
    const plan = (): Array<Array<[string, string]>> => {
      const missing = [...wanted].filter(([key]) => !file?.units[key]);
      const out: Array<Array<[string, string]>> = [];
      for (let i = 0; i < missing.length; i += EMBED_BATCH) out.push(missing.slice(i, i + EMBED_BATCH));
      return out;
    };
    let batches = plan();

    let saving: Promise<void> = Promise.resolve();
    const save = () => {
      const current = file;
      const name = fileName;
      if (!current || !name) return saving;
      const text = JSON.stringify(current);
      saving = saving
        .then(() => this.store.write(name, text))
        .then(async () => {
          for (const stale of staleNames) {
            if (stale !== name) await this.store.remove(stale).catch(() => {});
          }
          staleNames.clear();
        });
      return saving;
    };

    let next = 0;
    let failed = false;
    const worker = async () => {
      while (next < batches.length && !failed && !signal?.aborted) {
        const batch = batches[next++];
        try {
          const reply = await this.embed(
            config,
            "passage",
            batch.map(([, text]) => text.slice(0, MAX_EMBED_CHARS)),
            signal,
          );
          let replan = false;
          if (!file || file.space !== reply.space) {
            // The stored vectors are in another space: start over in this one.
            replan = file !== null;
            if (fileName) staleNames.add(fileName);
            file = { space: reply.space, dim: reply.dim, units: {} };
            fileName = vectorFileName(source.id, reply.space);
          }
          const target = file;
          batch.forEach(([key], i) => {
            target.units[key] = reply.vectors[i];
          });
          if (replan) {
            batches = plan();
            next = 0;
          }
          await save();
        } catch (e) {
          failed = true;
          this.logger?.debug(`Reading index stopped: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(EMBED_CONCURRENCY, batches.length) }, worker));

    const finished: ReadingVectorFile | null = file;
    if (!finished) return null;
    if (source.pageImages && !failed && !signal?.aborted && Date.now() >= this.pagesPausedUntil) {
      await this.indexPages(config, source.units, source.pageImages, finished, save, signal);
    }
    if (!source.keepOthers) {
      const kept = Object.fromEntries(Object.entries(finished.units).filter(([key]) => wanted.has(key)));
      if (Object.keys(kept).length !== Object.keys(finished.units).length) {
        finished.units = kept;
        await save();
      }
    }
    await saving.catch((e: unknown) => this.logger?.debug(`Reading index not saved: ${String(e)}`));
    const vectors = decodeFile(finished);
    this.memory.set(source.id, vectors);
    return vectors;
  }

  /** Embed with their image the PDF pages that hold images, a drawing or little text; mark the others checked. */
  private async indexPages(
    config: AiProviderConfig,
    units: readonly ReadingUnit[],
    imager: PageImager,
    file: ReadingVectorFile,
    save: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const pages = (file.pages ??= {});
    let imaged = Object.values(pages).filter((v) => v !== "").length;
    let stopped = false;
    let marked = false;
    const send = async (batch: Array<{ key: string; text: string; image: RefactorImage }>): Promise<void> => {
      try {
        const reply = await this.embedPages(config, batch.map(({ text, image }) => ({ text: text.slice(0, MAX_EMBED_CHARS), image })), signal);
        if (reply.space !== file.space) {
          stopped = true;
          return;
        }
        batch.forEach(({ key }, i) => {
          if (reply.vectors[i]) pages[key] = reply.vectors[i];
        });
        await save();
      } catch (e) {
        stopped = true;
        this.pagesPausedUntil = Date.now() + PAGE_RETRY_MS;
        this.logger?.debug(`Page images stopped: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    // One batch is sent while the next renders.
    let sending: Promise<void> = Promise.resolve();
    let batch: Array<{ key: string; text: string; image: RefactorImage }> = [];
    for (const u of units) {
      if (stopped || signal?.aborted || imaged >= MAX_PAGE_IMAGES) break;
      if (!u.pdf) continue;
      const key = pageKey(u);
      if (pages[key] !== undefined) continue;
      const drawing = await imager.drawing(u.n);
      if (!drawing) continue;
      if (!wantsPageImage(drawing, u.text)) {
        pages[key] = "";
        marked = true;
        continue;
      }
      const image = await imager.render(u.n);
      if (!image) continue;
      batch.push({ key, text: u.text, image });
      imaged++;
      if (batch.length >= PAGE_BATCH) {
        await sending;
        sending = send(batch);
        batch = [];
      }
    }
    await sending;
    if (batch.length > 0 && !stopped && !signal?.aborted) await send(batch);
    if (marked) await save();
  }

  /** The question's vector, or null on any failure or after `timeoutMs`. */
  async query(
    config: AiProviderConfig,
    question: string,
    timeoutMs = QUERY_EMBED_TIMEOUT_MS,
  ): Promise<{ space: string; vector: Int8Array } | null> {
    if (!ReadingIndex.supports(config)) return null;
    const last = this.lastQuery;
    if (last && last.question === question && last.space === this.space) return { space: last.space, vector: last.vector };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const reply = await this.embed(config, "query", [question.slice(0, MAX_EMBED_CHARS)], controller.signal);
      const vector = decodeVector(reply.vectors[0]);
      this.lastQuery = { question, space: reply.space, vector };
      return { space: reply.space, vector };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
