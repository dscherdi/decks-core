import { pageMarker } from "../pdf/pdf";
import { fuseReadingOrder, vectorRanking, type ReadingVectorSet } from "./reading-vectors";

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
  /** A part of a deck: its card numbers there, and its text and fronts with the numbers they are sent under. */
  cards?: { first: number; last: number; offset: number; text: string; fronts: readonly string[] };
}

/** What an answer was read from, for the line under it. */
export interface ChatRead {
  pages: number[];
  sections: string[];
  /** Cards of ticked decks, as ranges of their numbers. */
  cards?: Array<[number, number]>;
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

/** Parts from `first` to `last` by name; one part when they are the same. */
function spanName(first: ReadingUnit, last: ReadingUnit = first): string {
  if (first.cards && last.cards) {
    const from = first.cards.offset + first.cards.first;
    const to = last.cards.offset + last.cards.last;
    return from === to ? `[card ${from}]` : `[cards ${from}–${to}]`;
  }
  if (first === last) return first.pdf ? `p. ${first.n}` : `§${first.n}`;
  return `${first.pdf ? "pp." : "§§"} ${first.n}–${last.n}`;
}

/** A part as it is sent in full. */
function fullText(u: ReadingUnit): string {
  return u.cards?.text ?? u.text;
}

/** How much text these parts come to when sent whole. */
export function readingLength(units: readonly ReadingUnit[]): number {
  return units.reduce((n, u) => n + fullText(u).length, 0);
}

/** Ranges that follow on from each other as one. */
function joinedRanges(ranges: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [first, last] of ranges) {
    const before = out[out.length - 1];
    if (before && first === before[1] + 1) before[1] = last;
    else out.push([first, last]);
  }
  return out;
}

function snippet(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > SNIPPET_CHARS ? `${line.slice(0, SNIPPET_CHARS)}…` : line;
}

function mapLine(u: ReadingUnit): string {
  return `${spanName(u)}${u.heading ? ` · ${u.heading}` : ""} — ${snippet(u.text)}`;
}

/** Every card's question under its heading. */
function cardLines(u: ReadingUnit): string[] {
  return u.cards ? [...(u.heading ? [`### ${u.heading}`] : []), ...u.cards.fronts.map(snippet)] : [mapLine(u)];
}

/**
 * One line per part under its source; parts of one chapter are folded together
 * when that is too long. A `whole` question gets every card's question while they fit.
 */
export function sourceMap(units: readonly ReadingUnit[], budget: number, whole: boolean): string {
  const bySource = new Map<string, ReadingUnit[]>();
  for (const u of units) bySource.set(u.sourceKey, [...(bySource.get(u.sourceKey) ?? []), u]);

  const listed = (lines: (u: ReadingUnit) => string[]): string =>
    [...bySource.values()].flatMap((list) => [`## ${list[0].sourceTitle}`, ...list.flatMap(lines)]).join("\n");
  if (whole && units.some((u) => u.cards)) {
    const every = listed(cardLines);
    if (every.length <= budget) return every;
  }
  const detailed = listed((u) => [mapLine(u)]);
  if (detailed.length <= budget) return detailed;

  const folded: string[] = [];
  for (const list of bySource.values()) {
    folded.push(`## ${list[0].sourceTitle}`);
    let run: ReadingUnit[] = [];
    const flush = () => {
      if (run.length === 0) return;
      const first = run[0];
      const last = run[run.length - 1];
      folded.push(`${spanName(first, last)}${first.heading ? ` · ${first.heading}` : ""}`);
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
    /** Parts the question names, given in full before any other. */
    asked?: ReadonlyArray<{ sourceKey: string; n: number }>;
    whole?: boolean;
    /** The question's vector and the units' vectors, in one space. */
    vectors?: ReadingVectorSet;
  } = {},
): ChatReading {
  const budget = options.budget ?? CHAT_SOURCE_CHARS;
  const map = sourceMap(units, Math.floor(budget * (options.whole ? 1 : MAP_SHARE)), options.whole === true);
  let room = budget - map.length;
  const picked = new Set<number>();
  const take = (index: number): boolean => {
    const size = fullText(units[index]).length + 40;
    if (picked.has(index) || (size > room && (picked.size > 0 || size > budget))) return false;
    picked.add(index);
    room -= size;
    return true;
  };
  let byVectors = false;
  const askedSet = new Set((options.asked ?? []).map((a) => `${a.sourceKey}#${a.n}`));
  units.forEach((u, index) => {
    if (askedSet.has(`${u.sourceKey}#${u.n}`) && room > 0) take(index);
  });
  if (!options.whole) {
    const vectorRank = options.vectors ? vectorRanking(options.vectors, units) : null;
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
  const cards: Array<[number, number]> = [];
  units.forEach((u, index) => {
    if (!picked.has(index)) return;
    if (u.sourceKey !== lastSource) full.push(`## ${u.sourceTitle}`);
    lastSource = u.sourceKey;
    if (u.cards) {
      full.push([u.heading ? `### ${u.heading}` : "", u.cards.text].filter(Boolean).join("\n"));
      cards.push([u.cards.first, u.cards.last]);
    } else if (u.pdf) {
      full.push(`${pageMarker(u.n)}\n${u.text}`);
      read.pages.push(u.n);
    } else {
      const label = `${spanName(u)}${u.heading ? ` · ${u.heading}` : ""}`;
      full.push(`[${label}]\n${u.text}`);
      read.sections.push(label);
    }
  });
  read.pages = [...new Set(read.pages)].sort((a, b) => a - b);
  if (cards.length > 0) read.cards = joinedRanges(cards);

  const source = [
    "The sources are long, so here is a map of every part, one line each.",
    map,
    full.length > 0
      ? `These parts are given in full; answer from them, and if they do not hold the answer, say which parts of the map to read.\n\n${full.join("\n\n")}`
      : "Answer from the map and the cards listed; say which parts of the map to read for more.",
  ].join("\n\n");
  return { source, read, byVectors };
}
