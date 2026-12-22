import { CARD_CHILD_STATEMENTS } from "../../database/card-children";
import type { SqlJsValue } from "../../database/sql-types";
import type { DeckTemplate, TemplateRow } from "../../database/types";
import { encodeAnchorValue, formatAnchorToken, type AnchorRole, type AnchorValueKind } from "../../utils/anchors";
import {
  hadOtherClozeNumbers,
  keyedDeletionTexts,
  replaceClozeDeletions,
  scanClozeDeletions,
  scanLineDeletions,
} from "../../utils/cloze-scanner";
import { hash64 } from "../../utils/hash";
import { escapeTableCell } from "../../utils/markdown-table";
import { tableClozeSource } from "../../utils/anchor-carry";
import { FlashcardParser, type ParsedFlashcard } from "../FlashcardParser";
import type { RawDatabase } from "../FlashcardSynchronizer";
import type { HistoryLink } from "../ReviewHistoryRecovery";
import { parseOcclusionBack } from "../occlusion/OcclusionV2";
import { OcclusionV2Parser } from "../occlusion/OcclusionV2Parser";
import type { DirectoryCardContent } from "./deck-db";
import { removeDirectoryDeck } from "./DirectoryStore";
import {
  listDirectoryMediaRefs,
  parseDirectoryMediaPath,
  relocateDirectoryMedia,
  type DirectoryMediaRef,
} from "./media-refs";
import { parsedCardIds } from "./own-package";

/** One deck of a library package, as Copy to notes writes it. */
export interface LibraryCopyDeck {
  title: string;
  cards: DirectoryCardContent[];
}

export interface LibraryCopyOptions {
  /** Vault folder the notes go in, without a trailing slash. */
  folder: string;
  /** The vault's deck tag, which makes each note a deck. */
  deckTag: string;
  /** The level the notes' profile reads cards at. */
  headerLevel: number;
}

export interface LibraryCopyPlan {
  notes: Array<{ path: string; content: string }>;
  /** Each library card's id and the id its note card gets. */
  links: HistoryLink[];
  /** Files to copy from the library's media folder into `mediaFolder`. */
  media: DirectoryMediaRef[];
  mediaFolder: string;
  /** Template files by name, for the template folder. */
  templates: Array<{ name: string; content: string }>;
}

export type LibraryCopyErrorCode = "unsupported" | "mismatch";

export class LibraryCopyError extends Error {
  constructor(public readonly code: LibraryCopyErrorCode, message: string) {
    super(message);
    this.name = "LibraryCopyError";
  }
}

const ILLEGAL_PATH = /[\\/:*?"<>|#^[\]]/g;
const PATH_SEPARATOR = " › ";

interface Entry {
  kind: "header" | "cloze" | "table" | "occlusion";
  cards: DirectoryCardContent[];
  /** Table rows, each with its cards in the order a parse yields them. */
  rows?: DirectoryCardContent[][];
}

/** A cloze row's ids at the places its token names them by. */
function rowIds(cards: DirectoryCardContent[], source: string): (string | null)[] {
  if (!hadOtherClozeNumbers(source)) return cards.map((card) => noteCardIdFor(card.id));
  const ids: (string | null)[] = keyedDeletionTexts(source).map(() => null);
  for (const deletion of scanClozeDeletions(source)) {
    const card = cards.find((candidate) => candidate.clozeOrder === deletion.order);
    if (card) ids[deletion.keyOrder] = noteCardIdFor(card.id);
  }
  return ids;
}

function cleanSegment(segment: string): string {
  return segment.replace(ILLEGAL_PATH, " ").replace(/\s+/g, " ").trim();
}

/** A note card's id: the library card's kind and a hash of its id, so a repeated copy agrees. */
export function noteCardIdFor(libraryId: string): string {
  const underscore = libraryId.indexOf("_");
  const prefix = underscore > 0 ? libraryId.slice(0, underscore + 1) : "card_";
  return `${prefix}${hash64(`notes:${libraryId}`)}`;
}

function token(role: AnchorRole, kind: AnchorValueKind, ids: (string | null)[]): string {
  const value = encodeAnchorValue(kind, ids);
  return value === null ? "" : formatAnchorToken(role, value);
}

function tagSuffix(tags: readonly string[]): string {
  const sorted = [...new Set(tags)].sort();
  return sorted.length > 0 ? ` ${sorted.map((tag) => `#${tag}`).join(" ")}` : "";
}

function rowOf(card: DirectoryCardContent): TemplateRow {
  if (card.templateRow) return card.templateRow;
  return card.notes
    ? { headers: ["Front", "Back", "Notes"], cells: [card.front, card.back, card.notes] }
    : { headers: ["Front", "Back"], cells: [card.front, card.back] };
}

function byOrder(cards: DirectoryCardContent[]): DirectoryCardContent[] {
  return [...cards].sort((a, b) => (a.clozeOrder ?? 0) - (b.clozeOrder ?? 0));
}

/** The text a cloze card's deletions are counted in. */
function clozeSource(card: DirectoryCardContent): string {
  return card.templateRow ? tableClozeSource(card.templateRow.cells) : card.back;
}

/** `source` with one highlight, counted with those in code blocks, blanked and no other deletion left. */
function withOwnBlank(source: string, keyOrder: number): string {
  let before = 0;
  const lines = source.split("\n").map((line) => {
    const onLine = scanLineDeletions(line);
    const own = onLine[keyOrder - before];
    before += onLine.length;
    return own ? `${line.slice(0, own.start)}[...]${line.slice(own.end)}` : line;
  });
  return withoutDeletions(lines.join("\n"));
}

function withoutDeletions(source: string): string {
  return replaceClozeDeletions(source, (deletion) => deletion.text);
}

/**
 * Cards of a package made while every highlight in a code block counted, as a note can hold them:
 * deletions take today's number, one no note reads as a deletion becomes a card with its own blank.
 */
function asNoteCards(cards: readonly DirectoryCardContent[]): DirectoryCardContent[] {
  return cards.map((card) => {
    const source = clozeSource(card);
    if (card.type !== "cloze" || !hadOtherClozeNumbers(source)) return card;
    const deletions = scanClozeDeletions(source);
    const siblings = cards.filter(
      (c) => c.type === "cloze" && c.front === card.front && c.breadcrumb === card.breadcrumb && clozeSource(c) === source
    );
    const current = siblings.every((c) => deletions.some((d) => d.order === c.clozeOrder && d.text === c.clozeText));
    if (current) return card;
    const own = deletions.find((d) => d.keyOrder === card.clozeOrder);
    if (own) return { ...card, clozeOrder: own.order };
    const blanked = withOwnBlank(source, card.clozeOrder ?? 0);
    return {
      ...card,
      type: "table",
      front: card.front === source ? blanked : `${withoutDeletions(card.front)}\n\n${blanked}`,
      back: withoutDeletions(source),
      clozeText: null,
      clozeOrder: null,
      templateRow: null,
    };
  });
}

/** A deck's cards grouped as its note lays them out, in the order they first appear. */
function entriesOf(cards: readonly DirectoryCardContent[]): Entry[] {
  const entries = new Map<string, Entry>();
  const rows = new Map<string, DirectoryCardContent[]>();
  const add = (key: string, kind: Entry["kind"], card: DirectoryCardContent): Entry => {
    const entry = entries.get(key) ?? { kind, cards: [] };
    entry.cards.push(card);
    entries.set(key, entry);
    return entry;
  };
  for (const card of cards) {
    if (card.type === "header-paragraph") {
      add(`h:${card.id}`, "header", card);
    } else if (card.type === "image-occlusion-v2") {
      const image = parseOcclusionBack(card.back)?.image ?? "";
      add(`o:${JSON.stringify([card.breadcrumb, image])}`, "occlusion", card);
    } else if (card.type === "cloze" && !card.templateRow) {
      add(`c:${JSON.stringify([card.front, card.back, card.notes, card.breadcrumb])}`, "cloze", card);
    } else if (card.type === "table" || card.type === "cloze") {
      const row = rowOf(card);
      const entry = add(`t:${JSON.stringify([card.breadcrumb, [...card.tags].sort(), row.headers])}`, "table", card);
      const rowKey = JSON.stringify([card.breadcrumb, row]);
      const siblings = rows.get(rowKey);
      if (siblings) siblings.push(card);
      else {
        const fresh = [card];
        rows.set(rowKey, fresh);
        entry.rows = [...(entry.rows ?? []), fresh];
      }
    } else {
      throw new LibraryCopyError("unsupported", `Cards of type ${card.type} can't be written as notes yet`);
    }
  }
  return [...entries.values()];
}

/** One entry as markdown, its cards in the order a parse of it yields them. */
function renderEntry(
  entry: Entry,
  level: number,
  fallbackHeading: string,
  media: (text: string) => string
): { text: string; order: DirectoryCardContent[] } {
  const hashes = "#".repeat(level);
  const first = entry.cards[0];
  const heading = (text: string): string => `${hashes} ${text.replace(/\s+/g, " ").trim() || fallbackHeading}`;
  if (entry.kind === "header") {
    const body = `${media(first.back)}\n${token("h", "a", [noteCardIdFor(first.id)])}`;
    const notes = first.notes ? `\n\n---\n\n${media(first.notes)}` : "";
    return { text: `${heading(media(first.front))}${tagSuffix(first.tags)}\n\n${body}${notes}`, order: [first] };
  }
  if (entry.kind === "cloze") {
    const cards = byOrder(entry.cards);
    const lines = first.back.split("\n");
    const deletions = scanClozeDeletions(first.back);
    lines.forEach((line, index) => {
      const onLine = deletions.filter((deletion) => deletion.lineIndex === index);
      if (onLine.length === 0) return;
      const ids = onLine.map((deletion) => {
        const card = cards.find((candidate) => candidate.clozeOrder === deletion.order);
        return card ? noteCardIdFor(card.id) : null;
      });
      const mark = token("c", "p", ids);
      if (mark) lines[index] = `${line} ${mark}`;
    });
    const notes = first.notes ? `\n\n---\n\n${media(first.notes)}` : "";
    return { text: `${heading(media(first.front))}${tagSuffix(first.tags)}\n\n${media(lines.join("\n"))}${notes}`, order: cards };
  }
  if (entry.kind === "occlusion") {
    const doc = parseOcclusionBack(first.back);
    if (!doc) throw new LibraryCopyError("unsupported", "An occlusion card has no image");
    const stored = parseDirectoryMediaPath(doc.image);
    const image = stored ? media(`![[media/${stored.sha256}.${stored.ext}]]`) : doc.image;
    const yaml = OcclusionV2Parser.toYaml({ ...doc, image }).trimEnd();
    const order = doc.masks.flatMap((mask, index) => {
      const card = entry.cards.find((candidate) => candidate.clozeOrder === index);
      return card ? [card] : [];
    });
    return {
      text: `${heading(first.breadcrumb)}${tagSuffix(first.tags)}\n\n\`\`\`decks-occlusion\n${yaml}\n\`\`\``,
      order,
    };
  }
  const rows = entry.rows ?? [];
  const headers = rowOf(first).headers;
  const order: DirectoryCardContent[] = [];
  const lines = rows.map((siblings) => {
    const cells = rowOf(siblings[0]).cells.map((cell) => escapeTableCell(media(cell)));
    const cloze = siblings[0].type === "cloze";
    const source = tableClozeSource(rowOf(siblings[0]).cells);
    const ordered = cloze ? byOrder(siblings) : siblings.slice(0, 1);
    order.push(...ordered);
    const mark = cloze
      ? token("t", "p", rowIds(ordered, source))
      : token("t", "a", [noteCardIdFor(siblings[0].id)]);
    if (cells.length > 0 && mark) cells[0] = `${cells[0]} ${mark}`;
    return `| ${cells.join(" | ")} |`;
  });
  const head = `| ${headers.map(escapeTableCell).join(" | ")} |\n| ${headers.map(() => "---").join(" | ")} |`;
  return { text: `${heading(first.breadcrumb)}${tagSuffix(first.tags)}\n\n${head}\n${lines.join("\n")}`, order };
}

function parse(content: string, level: number): ParsedFlashcard[] {
  return FlashcardParser.parseInNoteOrder(content, { headerLevels: [level], cloze: true, exam: false });
}

/** A template as a file of the template folder, its media pointed at the copied files. */
function templateFile(template: DeckTemplate, media: (text: string) => string): string {
  const blocks = [
    ["front", template.frontType, template.frontTemplate],
    ["back", template.backType, template.backTemplate],
    ...(template.notesTemplate !== null ? [["notes", template.notesType ?? "md", template.notesTemplate]] : []),
  ].filter(([, , body]) => body.trim() !== "");
  const longest = Math.max(0, ...blocks.flatMap(([, , body]) => (body.match(/`+/g) ?? []).map((run) => run.length)));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const tags = template.tags.map((tag) => `  - ${tag.replace(/^#/, "")}`).join("\n");
  const body = blocks.map(([side, type, text]) => `${fence}decks-${type}-${side}\n${media(text)}\n${fence}`).join("\n\n");
  return `---\ntags:\n${tags}\n---\n\n${body}\n`;
}

function mediaOf(cards: readonly DirectoryCardContent[], templates: readonly DeckTemplate[]): DirectoryMediaRef[] {
  const found = new Map<string, DirectoryMediaRef>();
  const scan = (text: string): void => {
    for (const ref of listDirectoryMediaRefs(text)) found.set(ref.sha256, ref);
  };
  for (const card of cards) {
    [card.front, card.back, card.notes, ...(card.templateRow?.cells ?? [])].forEach(scan);
    const image = card.type === "image-occlusion-v2" ? parseOcclusionBack(card.back)?.image : undefined;
    const stored = image ? parseDirectoryMediaPath(image) : null;
    if (stored) found.set(stored.sha256, stored);
  }
  for (const template of templates) {
    [template.frontTemplate, template.backTemplate, template.notesTemplate ?? ""].forEach(scan);
  }
  return [...found.values()];
}

/**
 * Plan a library package as notes, one per deck, each card carrying the id its history moves to.
 * Every note is read back here, so a card that would not come through stops the copy early.
 */
export function planLibraryCopy(
  decks: readonly LibraryCopyDeck[],
  templates: readonly DeckTemplate[],
  options: LibraryCopyOptions
): LibraryCopyPlan {
  const level = Math.min(6, Math.max(1, Math.round(options.headerLevel) || 2));
  const mediaFolder = `${options.folder}/media`;
  const media = (text: string): string =>
    relocateDirectoryMedia(text, (ref) => `${mediaFolder}/${ref.sha256}.${ref.ext}`);
  const tag = options.deckTag.replace(/^#/, "").trim() || "flashcards";
  const usedPaths = new Set<string>();
  const notes: LibraryCopyPlan["notes"] = [];
  const links: HistoryLink[] = [];

  for (const deck of decks) {
    if (deck.cards.length === 0) continue;
    const segments = deck.title.split(PATH_SEPARATOR).map(cleanSegment).filter((part) => part.length > 0);
    const base = segments.join("/") || "Deck";
    let relative = base;
    for (let n = 2; usedPaths.has(relative.toLowerCase()); n++) relative = `${base} ${n}`;
    usedPaths.add(relative.toLowerCase());

    const leaf = segments[segments.length - 1] ?? "Deck";
    const sections: string[] = [];
    const deckLinks: HistoryLink[] = [];
    for (const entry of entriesOf(asNoteCards(deck.cards))) {
      const { text, order } = renderEntry(entry, level, leaf, media);
      const parsed = parse(text, level);
      const ids = parsedCardIds(parsed);
      const mismatch = (): LibraryCopyError =>
        new LibraryCopyError("mismatch", `“${entry.cards[0].front.slice(0, 60)}” would not come through as a note`);
      if (entry.kind === "cloze") {
        // A deletion the library holds once for two notes is written in both; the second becomes a new card.
        const at = new Map(ids.map((id, index) => [id, index]));
        for (const card of order) {
          const to = noteCardIdFor(card.id);
          const index = at.get(to);
          if (index === undefined || parsed[index].type !== card.type) throw mismatch();
          deckLinks.push({ from: card.id, to });
        }
      } else {
        if (parsed.length !== order.length || parsed.some((card, index) => card.type !== order[index].type)) {
          throw mismatch();
        }
        order.forEach((card, index) => deckLinks.push({ from: card.id, to: ids[index] }));
      }
      sections.push(text);
    }
    const content = `---\ntags:\n  - ${tag}\n---\n\n${sections.join("\n\n")}\n`;
    // Sections read alone and together must agree, or a neighbour changed how one parses.
    const whole = new Set(parsedCardIds(parse(content, level)));
    if (deckLinks.some((link) => !whole.has(link.to))) {
      throw new LibraryCopyError("mismatch", `The note for “${deck.title}” would not keep every card`);
    }
    notes.push({ path: `${options.folder}/${relative}.md`, content });
    links.push(...deckLinks);
  }

  const allCards = decks.flatMap((deck) => deck.cards);
  const templateNames = new Set<string>();
  const files = templates.map((template) => {
    const id = template.id.slice(template.id.lastIndexOf(":") + 1);
    const base = cleanSegment(id) || "template";
    let name = `${base}.md`;
    for (let n = 2; templateNames.has(name); n++) name = `${base} ${n}.md`;
    templateNames.add(name);
    return { name, content: templateFile(template, media) };
  });
  return { notes, links, media: mediaOf(allCards, templates), mediaFolder, templates: files };
}

function count(db: RawDatabase, sql: string, params: SqlJsValue[]): number {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    return stmt.step() ? Number(stmt.get()[0] ?? 0) : 0;
  } finally {
    stmt.free();
  }
}

// Both cards are live while the copy finishes, so the note card takes the scheduling as it stands.
const COPY_SCHEDULING_SQL = `UPDATE flashcards SET
    (state, due_date, interval, repetitions, difficulty, stability, lapses, last_reviewed, suspended_at, buried_until) =
    (SELECT state, due_date, interval, repetitions, difficulty, stability, lapses, last_reviewed, suspended_at, buried_until
       FROM flashcards WHERE id = ?),
    modified = ?
  WHERE id = ? AND EXISTS (SELECT 1 FROM flashcards WHERE id = ?)`;

// The overlay moved; the card's cached suspend and bury columns follow it.
const OVERLAY_COLUMNS_SQL = `UPDATE flashcards SET
    suspended_at = (SELECT suspended_at FROM card_state_overlays WHERE flashcard_id = ?),
    buried_until = (SELECT buried_until FROM card_state_overlays WHERE flashcard_id = ?)
  WHERE id = ? AND EXISTS (SELECT 1 FROM card_state_overlays WHERE flashcard_id = ?)`;

/**
 * Move each library card's reviews, overlays and memberships onto its note card, which takes
 * its scheduling, then remove the package. Returns the reviews moved and whether it was removed.
 */
export function finishLibraryCopy(
  db: RawDatabase,
  packageId: string,
  links: readonly HistoryLink[],
  now: string
): { moved: number; removed: boolean } {
  let moved = 0;
  for (const link of links) {
    if (link.from === link.to) continue;
    db.run(COPY_SCHEDULING_SQL, [link.from, now, link.to, link.from]);
    moved += count(db, "SELECT COUNT(*) FROM review_logs WHERE flashcard_id = ?", [link.from]);
    for (const statement of CARD_CHILD_STATEMENTS) {
      try {
        db.run(statement.sql(""), statement.params(link.from, link.to, now));
      } catch {
        // Table absent on databases that predate it.
      }
    }
    db.run(OVERLAY_COLUMNS_SQL, [link.to, link.to, link.to, link.to]);
  }
  return { moved, removed: removeDirectoryDeck(db, packageId, now) };
}
