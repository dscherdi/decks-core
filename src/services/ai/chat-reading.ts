import { pageMarker } from "../pdf/pdf";
import { fuseReadingOrder, vectorOrder } from "./reading-vectors";

/** A part of a ticked source that chat can read: a PDF page or a note section. */
export interface ReadingUnit {
  sourceKey: string;
  sourceTitle: string;
  /** The page for a PDF, the section number for a note. */
  n: number;
  pdf: boolean;
  /** The chapter a page is in, or a section's heading. */
  heading?: string;
  text: string;
  /** Concept terms the ledger found on it. */
  concepts?: readonly string[];
}

/** What an answer was read from, for the line under it. */
export interface ChatRead {
  pages: number[];
  sections: string[];
}

export interface ChatReading {
  source: string;
  read: ChatRead;
  /** True when embeddings ordered the parts. */
  byVectors?: boolean;
}

/** Sources longer than this are sent as a map plus the parts a question needs. */
export const CHAT_SOURCE_CHARS = 48_000;
/** The share of the budget the map may take; the rest is parts read in full. */
const MAP_SHARE = 0.25;
const SNIPPET_CHARS = 90;
const K1 = 1.2;
const B = 0.75;

const STOPWORDS = new Set(
  (
    "the a an and or of to in on for is are was were be been it its this that these those with as at by from " +
    "what which who whom how why when where does do did can could should would about into than then there their " +
    "der die das und oder ein eine einer eines den dem des ist sind war wie was wer warum wann wo mit von zu im " +
    "für auf aus bei nicht auch sich es le la les un une des du de et ou est sont dans pour sur avec que qui quoi " +
    "comment pourquoi el los las y o en por con qué cómo es son il lo gli e di da che per non"
  ).split(" "),
);

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

function stem(word: string): string {
  const bare = word.length > 4 ? word.replace(/(ungen|ung|ings|ing|ions|ion|ies|es|en|er|s|e|n)$/u, "") : word;
  return bare.slice(0, 7);
}

/** A text's search terms: accents folded, light stemming, character pairs for scripts without spaces. */
export function readingTerms(text: string): string[] {
  const out: string[] = [];
  for (const word of fold(text).match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (CJK.test(word)) {
      if (word.length === 1) out.push(word);
      for (let i = 0; i + 1 < word.length; i++) out.push(word.slice(i, i + 2));
      continue;
    }
    if (word.length < 2 || STOPWORDS.has(word)) continue;
    out.push(stem(word));
  }
  return out;
}

/** Units ranked for a question, best first (BM25; headings and concepts count double, cited parts are favoured). */
export function rankUnits(
  question: string,
  units: readonly ReadingUnit[],
  cited: ReadonlyArray<{ sourceKey: string; n: number }> = [],
): Array<{ index: number; score: number }> {
  const asked = [...new Set(readingTerms(question))];
  const docs = units.map((u) => {
    const terms = [
      ...readingTerms(u.text),
      ...readingTerms(`${u.heading ?? ""} ${(u.concepts ?? []).join(" ")}`).flatMap((t) => [t, t]),
    ];
    const tf = new Map<string, number>();
    for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { tf, length: terms.length };
  });
  const avg = docs.reduce((n, d) => n + d.length, 0) / Math.max(1, docs.length) || 1;
  const df = new Map<string, number>();
  for (const term of asked) df.set(term, docs.filter((d) => d.tf.has(term)).length);

  const scores = docs.map((d) =>
    asked.reduce((sum, term) => {
      const f = d.tf.get(term) ?? 0;
      if (f === 0) return sum;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      return sum + (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.length) / avg));
    }, 0),
  );
  const top = Math.max(0, ...scores);
  const citedSet = new Set(cited.map((c) => `${c.sourceKey}#${c.n}`));
  return units
    .map((u, index) => ({
      index,
      score: scores[index] + (citedSet.has(`${u.sourceKey}#${u.n}`) ? Math.max(top * 0.3, 0.01) : 0),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
}

function unitName(u: ReadingUnit): string {
  return u.pdf ? `p. ${u.n}` : `§${u.n}`;
}

function snippet(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > SNIPPET_CHARS ? `${line.slice(0, SNIPPET_CHARS)}…` : line;
}

/** One line per part under its source; parts of one chapter are folded together when that is too long. */
function buildMap(units: readonly ReadingUnit[], budget: number): string {
  const bySource = new Map<string, ReadingUnit[]>();
  for (const u of units) bySource.set(u.sourceKey, [...(bySource.get(u.sourceKey) ?? []), u]);

  const detailed = [...bySource.values()]
    .map((list) => [
      `## ${list[0].sourceTitle}`,
      ...list.map((u) => `${unitName(u)}${u.heading ? ` · ${u.heading}` : ""} — ${snippet(u.text)}`),
    ])
    .flat()
    .join("\n");
  if (detailed.length <= budget) return detailed;

  const folded: string[] = [];
  for (const list of bySource.values()) {
    folded.push(`## ${list[0].sourceTitle}`);
    let run: ReadingUnit[] = [];
    const flush = () => {
      if (run.length === 0) return;
      const first = run[0];
      const last = run[run.length - 1];
      const span = run.length === 1 ? unitName(first) : `${first.pdf ? "pp." : "§§"} ${first.n}–${last.n}`;
      folded.push(`${span}${first.heading ? ` · ${first.heading}` : ""}`);
      run = [];
    };
    for (const u of list) {
      if (run.length > 0 && run[0].heading !== u.heading) flush();
      run.push(u);
    }
    flush();
  }
  const text = folded.join("\n");
  return text.length <= budget ? text : `${text.slice(0, budget)}…`;
}

/**
 * Sources too long to send whole, as a map of every part and the parts this
 * question most likely needs in full. `whole` questions (what did I miss, an
 * overview) get the map only. No model call: parts are ranked locally.
 */
export function mapReading(
  question: string,
  units: readonly ReadingUnit[],
  options: {
    budget?: number;
    cited?: ReadonlyArray<{ sourceKey: string; n: number }>;
    whole?: boolean;
    /** The question's vector and the units' vectors, in one space. */
    vectors?: { query: Int8Array; units: ReadonlyMap<string, Int8Array> };
  } = {},
): ChatReading {
  const budget = options.budget ?? CHAT_SOURCE_CHARS;
  const map = buildMap(units, Math.floor(budget * (options.whole ? 1 : MAP_SHARE)));
  let room = budget - map.length;
  const picked = new Set<number>();
  const take = (index: number): boolean => {
    const size = units[index].text.length + 40;
    if (picked.has(index) || (size > room && (picked.size > 0 || size > budget))) return false;
    picked.add(index);
    room -= size;
    return true;
  };
  let byVectors = false;
  if (!options.whole) {
    const vectorRank = options.vectors ? vectorOrder(options.vectors.query, units, options.vectors.units) : null;
    let order: number[];
    if (vectorRank) {
      const citedSet = new Set((options.cited ?? []).map((c) => `${c.sourceKey}#${c.n}`));
      const cited = units.flatMap((u, i) => (citedSet.has(`${u.sourceKey}#${u.n}`) ? [i] : []));
      order = fuseReadingOrder(vectorRank, rankUnits(question, units), cited);
      byVectors = true;
    } else {
      const ranked = rankUnits(question, units, options.cited);
      const scored = ranked.filter((r) => r.score > 0);
      order = (scored.length > 0 ? scored : ranked).map((r) => r.index);
    }
    for (const index of order.slice(0, 12)) if (room > 0) take(index);
    // An explanation often runs across a page break: the best parts' neighbours come next.
    for (const index of order.slice(0, 4)) {
      for (const next of [index + 1, index - 1]) {
        if (room > 0 && units[next]?.sourceKey === units[index].sourceKey) take(next);
      }
    }
    for (const index of order.slice(12)) if (room > 0) take(index);
  }

  const full: string[] = [];
  let lastSource = "";
  const read: ChatRead = { pages: [], sections: [] };
  units.forEach((u, index) => {
    if (!picked.has(index)) return;
    if (u.sourceKey !== lastSource) full.push(`## ${u.sourceTitle}`);
    lastSource = u.sourceKey;
    if (u.pdf) {
      full.push(`${pageMarker(u.n)}\n${u.text}`);
      read.pages.push(u.n);
    } else {
      const label = `${unitName(u)}${u.heading ? ` · ${u.heading}` : ""}`;
      full.push(`[${label}]\n${u.text}`);
      read.sections.push(label);
    }
  });
  read.pages = [...new Set(read.pages)].sort((a, b) => a - b);

  const source = [
    "The sources are long, so here is a map of every part, one line each.",
    map,
    full.length > 0
      ? `These parts are given in full; answer from them, and if they do not hold the answer, say which parts of the map to read.\n\n${full.join("\n\n")}`
      : "Answer from the map and the cards listed; say which parts of the map to read for more.",
  ].join("\n\n");
  return { source, read, byVectors };
}
