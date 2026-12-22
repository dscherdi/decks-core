/// <reference lib="es2021.intl" />
import type { AiCitedCard, AiNotebookSource, Flashcard } from "../../database/types";
import type { IDatabaseService } from "../../database/DatabaseService.interface";
import { I18n } from "../../i18n/I18n";
import { scanLineDeletions } from "../../utils/cloze-scanner";
import { replaceComments } from "../../utils/comments";
import { deckNamesOf, findScope, scopeDisplayName, type ScopeNode } from "../../utils/stats-scope";
import { noteCardGroups } from "../ReverseCards";
import { sourceMap, type ReadingUnit } from "./chat-reading";
import { formatPageList } from "./coverage";
import type { GeneratedCard } from "./generation-prompt";
import { splitCitations } from "./page-citations";

/** The most cards a deck source reads; the rest are left out and the source says so. */
export const DECK_SOURCE_MAX_CARDS = 2_000;
/** How many cards "the ones I miss most" names. */
export const MISSED_MOST_CARDS = 5;

const UNIT_CHARS = 1_500;
const MIN_UNIT_CHARS = 400;
const CARD_CHARS = 3_000;

const PICTURE_RE =
  /!\[\[[^\]|#]+\.(?:png|jpe?g|gif|webp|svg|avif|bmp)(?:[|#][^\]]*)?\]\]|!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>/gi;
const PICTURE = "(picture)";

/** One card of a deck source: cloze siblings, picture labels and reverse cards count once. */
export interface DeckSourceCard {
  /** Its number in this source, from 1. */
  n: number;
  /** The flashcard a citation opens. */
  id: string;
  /** Every flashcard it stands for. */
  ids: string[];
  deckId: string;
  deck: string;
  /** The headings above it in its note. */
  heading: string;
  front: string;
  /** The answer as Markdown; a picture's labels for a labelled picture. */
  back: string;
  /** What chat reads, without the number. */
  text: string;
  missed: number;
  /** When it is next due; null while it is new. */
  due: string | null;
  /** A side holds nothing but a picture, so chat cannot read it. */
  picture: boolean;
}

export interface DeckSource {
  name: string;
  cards: DeckSourceCard[];
  /** The scope holds more cards than are read. */
  more: boolean;
}

function withoutPictures(text: string): string {
  return text.replace(PICTURE_RE, "").trim();
}

function readable(text: string): string {
  const clean = replaceComments(text, () => "").replace(PICTURE_RE, PICTURE).trim();
  return clean.length > CARD_CHARS ? `${clean.slice(0, CARD_CHARS)}…` : clean;
}

function withoutClozeMarks(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      let out = "";
      let at = 0;
      for (const d of scanLineDeletions(line)) {
        out += line.slice(at, d.start) + d.text;
        at = d.end;
      }
      return out + line.slice(at);
    })
    .join("\n");
}

function isOcclusion(card: Flashcard): boolean {
  return card.type === "image-occlusion" || card.type === "image-occlusion-v2";
}

/** Cards that share one note card: its reverse cards, and the siblings of a cloze or a labelled picture. */
function sourceGroups(cards: readonly Flashcard[]): Flashcard[][] {
  const groups: Flashcard[][] = [];
  const siblings = new Map<string, Flashcard[]>();
  for (const { card, rows } of noteCardGroups(cards)) {
    const ordered = [card, ...rows.filter((row) => row !== card)];
    if (card.type !== "cloze" && !isOcclusion(card)) {
      groups.push(ordered);
      continue;
    }
    const key = [card.deckId, card.type, card.front, card.back].join("\u0000");
    const found = siblings.get(key);
    if (found) found.push(...ordered);
    else {
      siblings.set(key, ordered);
      groups.push(ordered);
    }
  }
  return groups;
}

function sourceCard(rows: readonly Flashcard[], n: number, deck: string): DeckSourceCard {
  const card = rows[0];
  const labels = isOcclusion(card) ? rows.map((r) => r.clozeText?.trim() ?? "").filter(Boolean) : [];
  const back = isOcclusion(card) ? labels.map((l) => `- ${l}`).join("\n") : card.back;
  const answer = card.type === "cloze" ? withoutClozeMarks(back) : back;
  const picture = isOcclusion(card)
    ? labels.length === 0
    : withoutPictures(card.front) === "" || withoutPictures(answer) === "";
  const lines = [
    readable(card.front),
    isOcclusion(card) ? `Labels in the picture: ${labels.join(", ") || "none"}` : `Answer: ${readable(answer)}`,
  ];
  if (card.notes.trim()) lines.push(`Note: ${readable(card.notes)}`);
  const studied = rows.filter((r) => r.state !== "new").map((r) => r.dueDate);
  return {
    n,
    id: card.id,
    ids: rows.map((r) => r.id),
    deckId: card.deckId,
    deck,
    heading: card.breadcrumb.replace(/ > /g, " › "),
    front: card.front,
    back,
    text: lines.join("\n"),
    missed: rows.reduce((sum, r) => sum + r.lapses, 0),
    due: studied.length > 0 ? studied.reduce((a, b) => (a < b ? a : b)) : null,
    picture,
  };
}

/** Flashcards as the numbered cards of a source, in the order given. */
export function deckSourceCards(
  cards: readonly Flashcard[],
  deckNames: ReadonlyMap<string, string>,
  limit = DECK_SOURCE_MAX_CARDS,
): { cards: DeckSourceCard[]; more: boolean } {
  const groups = sourceGroups(cards);
  return {
    cards: groups.slice(0, limit).map((rows, i) => sourceCard(rows, i + 1, deckNames.get(rows[0].deckId) ?? "")),
    more: groups.length > limit,
  };
}

/** Rows a deck may hold per card read, so a deck of clozes still fills the limit. */
const ROWS_PER_CARD = 4;

/** The cards of a deck source as they are now, in note order; null when its scope no longer exists. */
export async function readDeckSource(
  db: Pick<IDatabaseService, "getFlashcardsByDeck" | "getFlashcardsForCustomDeck" | "querySql">,
  tree: ScopeNode,
  scope: string,
  limit = DECK_SOURCE_MAX_CARDS,
): Promise<DeckSource | null> {
  const node = findScope(tree, scope);
  if (!node) return null;
  const rows: Flashcard[] = [];
  let unread = 0;
  if (node.kind === "custom") {
    rows.push(...(await db.getFlashcardsForCustomDeck(node.scope.slice("custom:".length))));
  } else {
    unread = node.deckIds.length;
    for (const deckId of node.deckIds) {
      rows.push(...(await db.getFlashcardsByDeck(deckId)));
      unread--;
      if (rows.length > limit * ROWS_PER_CARD) break;
    }
  }
  const ordered = await inNoteOrder(db, rows);
  const { cards, more } = deckSourceCards(ordered, deckNamesOf(tree), limit);
  return { name: scopeDisplayName(node), cards, more: more || unread > 0 };
}

/** Rows grouped by deck in the order the decks appear, each deck in its note's order. */
async function inNoteOrder(db: Pick<IDatabaseService, "querySql">, rows: readonly Flashcard[]): Promise<Flashcard[]> {
  const deckIds = [...new Set(rows.map((r) => r.deckId))];
  if (deckIds.length === 0) return [];
  const position = new Map<string, number>();
  const batch = 500;
  for (let i = 0; i < deckIds.length; i += batch) {
    const ids = deckIds.slice(i, i + batch);
    const found = await db.querySql<{ id: string; note_position: number | null }>(
      `SELECT id, note_position FROM flashcards WHERE deck_id IN (${ids.map(() => "?").join(", ")})`,
      ids,
      { asObject: true },
    );
    for (const row of found) if (row.note_position !== null) position.set(row.id, row.note_position);
  }
  const deckAt = new Map(deckIds.map((id, i) => [id, i]));
  const last = Number.MAX_SAFE_INTEGER;
  return rows
    .map((row, i) => ({ row, i }))
    .sort(
      (a, b) =>
        (deckAt.get(a.row.deckId) ?? 0) - (deckAt.get(b.row.deckId) ?? 0) ||
        (position.get(a.row.id) ?? last) - (position.get(b.row.id) ?? last) ||
        a.i - b.i,
    )
    .map(({ row }) => row);
}

/** What a deck source reads, for its own page: every card, or the first ones of a deck past the limit. */
export function deckReadLine(deck: Pick<DeckSource, "cards" | "more">): string {
  const t = I18n.t.modals.aiGenerator.notebook;
  return deck.more
    ? `${t.kindDeck} · ${I18n.format(t.deckFirst, { max: deck.cards.length })}`
    : `${I18n.format(t.deckCards, { count: deck.cards.length })} · ${t.deckCurrent}`;
}

/** The cards missed most often, most missed first; empty while nothing was missed. */
export function missedMost(cards: readonly DeckSourceCard[], limit = MISSED_MOST_CARDS): DeckSourceCard[] {
  return cards
    .filter((c) => c.missed > 0)
    .sort((a, b) => b.missed - a.missed || a.n - b.n)
    .slice(0, limit);
}

// --- What chat reads -------------------------------------------------------

/** A ticked deck in one question. Numbers run on across decks: a card is sent as `offset + n`. */
export interface AskedDeck {
  source: Pick<AiNotebookSource, "key">;
  name: string;
  cards: readonly DeckSourceCard[];
  offset: number;
}

/** The ticked decks with the numbers their cards are sent under. */
export function askedDecks(
  decks: ReadonlyArray<{ source: Pick<AiNotebookSource, "key">; name: string; cards: readonly DeckSourceCard[] }>,
): AskedDeck[] {
  let offset = 0;
  return decks.map((d) => {
    const asked = { source: d.source, name: d.name, cards: d.cards, offset };
    offset += d.cards.length;
    return asked;
  });
}

function cardLabel(n: number): string {
  return `[card ${n}]`;
}

/** What is sent of a card. Review history stays on the device. */
function sentCard(card: DeckSourceCard, offset: number): string {
  return `${cardLabel(offset + card.n)} ${card.text}`;
}

function unitHeading(card: DeckSourceCard, severalDecks: boolean): string {
  return severalDecks ? [card.deck, card.heading].filter(Boolean).join(" › ") : card.heading;
}

/** A deck as numbered parts of neighbouring cards: one heading per part, short parts joined to the next. */
export function deckReadingUnits(deck: AskedDeck): ReadingUnit[] {
  const severalDecks = new Set(deck.cards.map((c) => c.deckId)).size > 1;
  const parts: Array<{ heading: string; cards: DeckSourceCard[]; size: number }> = [];
  for (const card of deck.cards) {
    const heading = unitHeading(card, severalDecks);
    const last = parts[parts.length - 1];
    const fits = last !== undefined && last.size + card.text.length <= UNIT_CHARS;
    if (last && fits && (last.heading === heading || last.size < MIN_UNIT_CHARS)) {
      last.cards.push(card);
      last.size += card.text.length;
      continue;
    }
    parts.push({ heading, cards: [card], size: card.text.length });
  }
  return parts.map((part, i) => {
    const headings = part.cards.map((c) => unitHeading(c, severalDecks));
    // A part over several headings names each later one above its first card.
    const mixed = headings.some((h) => h !== part.heading);
    const lines = (text: (c: DeckSourceCard) => string): string =>
      part.cards
        .map((c, at) => (mixed && at > 0 && headings[at] && headings[at] !== headings[at - 1] ? `${headings[at]}\n${text(c)}` : text(c)))
        .join("\n\n");
    return {
      sourceKey: deck.source.key,
      sourceTitle: deck.name,
      n: i + 1,
      pdf: false,
      ...(part.heading ? { heading: part.heading } : {}),
      text: lines((c) => c.text),
      cards: {
        first: part.cards[0].n,
        last: part.cards[part.cards.length - 1].n,
        offset: deck.offset,
        text: lines((c) => sentCard(c, deck.offset)),
        fronts: part.cards.map((c) => `${cardLabel(deck.offset + c.n)} ${c.text.split("\n", 1)[0]}`),
      },
    };
  });
}

/** A whole deck as chat reads it: every card under its number, headings between them. */
export function deckChatSource(deck: AskedDeck): string {
  return deckReadingUnits(deck)
    .map((u) => [u.heading ? `### ${u.heading}` : "", u.cards?.text ?? u.text].filter(Boolean).join("\n"))
    .join("\n\n");
}

/** The ticked decks' cards as cards already made, so none is made again. */
export function deckKnownCards(decks: readonly AskedDeck[]): GeneratedCard[] {
  return decks.flatMap((d) => d.cards.map((c) => ({ front: c.front, back: c.back, notes: "" })));
}

/** A deck for a short overview: every card while that fits, else the cards' questions. */
export function deckOverviewSource(deck: AskedDeck, budget: number): string {
  const text = deckChatSource(deck);
  if (text.length <= budget) return text;
  return sourceMap(deckReadingUnits(deck), budget, true).split("\n").slice(1).join("\n");
}

/** The reading units that hold these cards, for a question about them. */
export function unitsOfCards(
  units: readonly ReadingUnit[],
  decks: readonly AskedDeck[],
  cardIds: Iterable<string>,
): Array<{ sourceKey: string; n: number }> {
  const wanted = new Set(cardIds);
  return units
    .filter((u) => {
      const range = u.cards;
      if (!range) return false;
      const deck = decks.find((d) => d.source.key === u.sourceKey);
      return deck?.cards.slice(range.first - 1, range.last).some((c) => c.ids.some((id) => wanted.has(id))) ?? false;
    })
    .map((u) => ({ sourceKey: u.sourceKey, n: u.n }));
}

// --- Citations -------------------------------------------------------------

function sentNumbers(decks: readonly AskedDeck[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const deck of decks) {
    for (const card of deck.cards) for (const id of card.ids) if (!out.has(id)) out.set(id, deck.offset + card.n);
  }
  return out;
}

/** A question that names its cards, as sent; the reader sees it without the numbers. */
export function questionAboutCards(question: string, cardIds: readonly string[], decks: readonly AskedDeck[]): string {
  const sent = sentNumbers(decks);
  const numbers = [...new Set(cardIds.flatMap((id) => sent.get(id) ?? []))];
  return numbers.length > 0 ? `${question} [${numbers.map((n) => `card ${n}`).join(", ")}]` : question;
}

/** The cards an answer names, in the order it names them; numbers no card has are left out. */
export function citedCards(numbers: readonly number[], decks: readonly AskedDeck[]): AiCitedCard[] {
  const out: AiCitedCard[] = [];
  for (const n of new Set(numbers)) {
    const deck = decks.find((d) => n > d.offset && n <= d.offset + d.cards.length);
    const card = deck?.cards[n - deck.offset - 1];
    if (!deck || !card) continue;
    out.push({ n, id: card.id, key: deck.source.key, ...(deck.offset > 0 ? { at: card.n } : {}) });
  }
  return out;
}

/** The number a cited card is shown under: its number in its own deck when the answer was written. */
export function citedNumber(card: AiCitedCard): number {
  return card.at ?? card.n;
}

/**
 * An earlier answer with its cards under the numbers they are sent as now, so a
 * follow-up never reads an old number as another card. A card no longer sent loses its citation.
 */
export function renumberCards(text: string, cards: readonly AiCitedCard[], decks: readonly AskedDeck[]): string {
  const sent = sentNumbers(decks);
  const idOf = new Map(cards.map((c) => [c.n, c.id]));
  const out: string[] = [];
  for (const part of splitCitations(text)) {
    if ("text" in part) out.push(part.text);
    else if ("pages" in part) out.push(part.raw);
    else {
      const numbers = part.cards.flatMap((n) => sent.get(idOf.get(n) ?? "") ?? []);
      if (numbers.length > 0) out.push(`[${numbers.map((n) => `card ${n}`).join(", ")}]`);
      else if (out.length > 0) out[out.length - 1] = out[out.length - 1].replace(/ $/, "");
    }
  }
  return out.join("");
}

/** An answer as the back of a card: its card citations taken out, since a deck's numbers move. */
export function withoutCardCitations(text: string): string {
  let out = "";
  let dropped = false;
  for (const part of splitCitations(text)) {
    if ("cards" in part) {
      out = out.replace(/ +$/, "");
      dropped = true;
      continue;
    }
    let next = "text" in part ? part.text : part.raw;
    if (dropped && out.endsWith("(") && next.startsWith(")")) {
      out = out.replace(/ *\($/, "");
      next = next.slice(1);
    } else if (dropped && /(?:^|[\s(])[*_(]*$/.test(out)) {
      // At the start of a line or of bold text, the space after the citation goes too.
      next = next.replace(/^ +/, "");
    }
    out += next;
    dropped = false;
  }
  return out.trim();
}

// --- How it reads on screen ------------------------------------------------

function notebookStrings() {
  return I18n.t.modals.aiGenerator.notebook;
}

/** Names as the language joins them: "a, b and c". */
export function joinedNames(names: readonly string[]): string {
  return new Intl.ListFormat(I18n.code, { type: "conjunction" }).format(names);
}

const NAMED_CARDS = 6;

/** The line under an answer: "From cards 31, 34 and 35". */
export function fromCardsLabel(cards: readonly AiCitedCard[]): string {
  const t = notebookStrings();
  const numbers = [...new Set(cards.map(citedNumber))].sort((a, b) => a - b);
  if (cards.length > NAMED_CARDS) return I18n.format(t.fromCardCount, { count: cards.length });
  return I18n.format(t.fromCards, { count: numbers.length, list: joinedNames(numbers.map(String)) });
}

/** Card numbers as ranges, for the line that says what an answer was read from. */
export function readCardsLabel(ranges: ReadonlyArray<readonly [number, number]>): string {
  const numbers = ranges.flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, i) => first + i));
  return I18n.format(notebookStrings().readCards, { count: numbers.length, range: formatPageList(numbers) });
}

function sentence(parts: readonly string[]): string {
  const text = parts.filter(Boolean).join(" · ");
  return text.charAt(0).toLocaleUpperCase(I18n.code) + text.slice(1);
}

const DAY_MS = 86_400_000;

/** "due tomorrow", "due in 3 days", or "new" for a card never studied; an overdue card is due today. */
export function cardDueLabel(due: string | null, now: Date = new Date()): string {
  const t = notebookStrings();
  if (due === null) return t.cardNew;
  const at = new Date(due);
  const midnight = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.max(0, Math.round((midnight(at) - midnight(now)) / DAY_MS));
  const rtf = new Intl.RelativeTimeFormat(I18n.code, { numeric: "auto" });
  const when = days >= 60 ? rtf.format(Math.round(days / 30), "month") : rtf.format(days, "day");
  return I18n.format(t.cardDue, { when });
}

/** Under a card opened from an answer: "Missed 4 times · due tomorrow". */
export function cardStudyLine(card: Pick<DeckSourceCard, "missed" | "due">, now: Date = new Date()): string {
  const missed = card.missed > 0 ? I18n.format(notebookStrings().missedTimes, { count: card.missed }) : "";
  return sentence([missed, cardDueLabel(card.due, now)]);
}

/** Where a card is: "Cell biology › Transport". */
export function cardPlace(card: Pick<DeckSourceCard, "deck" | "heading">): string {
  return [card.deck, card.heading].filter(Boolean).join(" › ");
}

/** Under a card in its source's list: "Transport · missed 3 times"; the last heading only. */
export function cardListLine(card: Pick<DeckSourceCard, "heading" | "deck" | "missed">, severalDecks: boolean): string {
  const last = card.heading.split(" › ").pop() ?? "";
  const place = severalDecks ? cardPlace({ deck: card.deck, heading: last }) : last;
  return sentence([place, card.missed > 0 ? I18n.format(notebookStrings().missedTimes, { count: card.missed }) : ""]);
}
