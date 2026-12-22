import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { SqlJsValue } from "../database/sql-types";
import type { Flashcard } from "../database/types";
import { naturalCompare } from "../utils/string";
import { TAG_SOURCE } from "../utils/tag-syntax";
import type { RawDatabase } from "./FlashcardSynchronizer";
import type { CardTagsOp } from "./SyncLog.types";

/** One row per card and tag; newer wins, so two devices tagging one card keep both tags. */
export const UPSERT_CARD_TAG_SQL = `
  INSERT INTO card_tags (flashcard_id, tag, present, modified) VALUES (?, ?, ?, ?)
  ON CONFLICT(flashcard_id, tag) DO UPDATE SET present = excluded.present, modified = excluded.modified
  WHERE excluded.modified > card_tags.modified`;

type TagStore = Pick<IDatabaseService, "querySql" | "executeSql">;

export interface CardTagChange {
  add?: readonly string[];
  remove?: readonly string[];
}

const TAG = new RegExp(`^${TAG_SOURCE}$`, "u");
/** Bound parameters SQLite takes in one statement, with room to spare. */
const IDS_PER_QUERY = 400;

/** A typed tag as cards carry tags (lowercase, no `#`), or null when Obsidian would not read it as a tag. */
export function normalizeCardTag(text: string): string | null {
  const bare = text.trim().replace(/^#/, "").replace(/\s+/g, "-");
  if (!TAG.test(`#${bare}`) || bare.endsWith("/")) return null;
  return bare.toLowerCase();
}

/** Every tag a card has: its note's first, then the ones put on the card itself. */
export function allCardTags(card: Pick<Flashcard, "tags" | "ownTags">): string[] {
  return card.ownTags?.length ? [...new Set([...card.tags, ...card.ownTags])] : card.tags;
}

/** The tags put on cards themselves, by card id. */
export async function loadCardTags(db: Pick<IDatabaseService, "querySql">): Promise<Map<string, string[]>> {
  const rows = await db.querySql<{ flashcard_id: string; tag: string }>(
    "SELECT flashcard_id, tag FROM card_tags WHERE present = 1 ORDER BY flashcard_id, tag",
    [],
    { asObject: true }
  );
  const tags = new Map<string, string[]>();
  for (const row of rows) {
    const list = tags.get(row.flashcard_id);
    if (list) list.push(row.tag);
    else tags.set(row.flashcard_id, [row.tag]);
  }
  return tags;
}

/** The cards with their own tags filled in. */
export function withOwnTags(cards: Flashcard[], tags: ReadonlyMap<string, string[]>): Flashcard[] {
  return cards.map((card) => {
    const ownTags = tags.get(card.id);
    return ownTags || card.ownTags ? { ...card, ownTags } : card;
  });
}

type TaggedCard = Pick<Flashcard, "id" | "tags" | "ownTags">;

export interface CardTagCount {
  tag: string;
  count: number;
}

/** Every tag with how many cards have it: those put on cards, then those only notes give. */
export function countCardTags(cards: readonly TaggedCard[]): { own: CardTagCount[]; note: CardTagCount[] } {
  const counts = new Map<string, number>();
  const own = new Set<string>();
  for (const card of cards) {
    for (const tag of card.ownTags ?? []) own.add(tag);
    for (const tag of allCardTags(card)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const list = [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => naturalCompare(a.tag, b.tag));
  return { own: list.filter(({ tag }) => own.has(tag)), note: list.filter(({ tag }) => !own.has(tag)) };
}

/** How many of the cards have a tag, and how many have it only from their note, where it cannot be taken off. */
export function cardTagState(cards: readonly TaggedCard[], tag: string): { on: number; fixed: number } {
  let on = 0;
  let fixed = 0;
  for (const card of cards) {
    const fromNote = card.tags.includes(tag);
    if (fromNote || card.ownTags?.includes(tag)) on++;
    if (fromNote) fixed++;
  }
  return { on, fixed };
}

export interface CardTagEdit {
  cardIds: string[];
  change: CardTagChange;
}

/** The writes that put tags on these cards and take others off, leaving out cards that need no change. */
export function planCardTagEdits(cards: readonly TaggedCard[], change: CardTagChange): CardTagEdit[] {
  const edits: CardTagEdit[] = [];
  for (const tag of change.add ?? []) {
    const cardIds = cards.filter((card) => !allCardTags(card).includes(tag)).map((card) => card.id);
    if (cardIds.length > 0) edits.push({ cardIds, change: { add: [tag] } });
  }
  for (const tag of change.remove ?? []) {
    const cardIds = cards.filter((card) => card.ownTags?.includes(tag)).map((card) => card.id);
    if (cardIds.length > 0) edits.push({ cardIds, change: { remove: [tag] } });
  }
  return edits;
}

/** The writes that take planned edits back. */
export function undoCardTagEdits(edits: readonly CardTagEdit[]): CardTagEdit[] {
  return edits.map(({ cardIds, change }) => ({ cardIds, change: { add: change.remove, remove: change.add } }));
}

/** Whether a search matches one of the card's tags; a query typed with `#` means only tags. */
export function cardTagsMatch(card: Pick<Flashcard, "tags" | "ownTags">, query: string): boolean {
  const bare = query.trim().toLowerCase().replace(/^#/, "");
  return bare !== "" && allCardTags(card).some((tag) => tag.includes(bare));
}

/** Puts tags on cards or takes them off, leaving their notes alone; returns the op other devices need. */
export async function writeCardTags(
  db: TagStore,
  cardIds: readonly string[],
  change: CardTagChange,
  now: string
): Promise<CardTagsOp | null> {
  const add = [...new Set(change.add ?? [])];
  const remove = [...new Set(change.remove ?? [])].filter((tag) => !add.includes(tag));
  if (cardIds.length === 0 || add.length + remove.length === 0) return null;
  let last = "";
  for (let i = 0; i < cardIds.length; i += IDS_PER_QUERY) {
    const ids = cardIds.slice(i, i + IDS_PER_QUERY);
    const rows = await db.querySql<{ last: string | null }>(
      `SELECT MAX(modified) AS last FROM card_tags WHERE flashcard_id IN (${ids.map(() => "?").join(", ")})`,
      ids,
      { asObject: true }
    );
    if (rows[0]?.last && rows[0].last > last) last = rows[0].last;
  }
  // An undo can land in the same millisecond as the change it takes back, and must still win.
  const at = last >= now ? new Date(Date.parse(last) + 1).toISOString() : now;
  const op: CardTagsOp = { o: "card_tags", p: { cards: [...cardIds], add, remove, at } };
  await applyCardTags(db, op);
  return op;
}

/** Writes an op's tags, each only where nothing newer is stored. */
export async function applyCardTags(db: Pick<IDatabaseService, "executeSql">, op: CardTagsOp): Promise<void> {
  const { cards, add, remove, at } = op.p;
  for (const id of cards) {
    for (const tag of add) await db.executeSql(UPSERT_CARD_TAG_SQL, [id, tag, 1, at]);
    for (const tag of remove) await db.executeSql(UPSERT_CARD_TAG_SQL, [id, tag, 0, at]);
  }
}

/** Folds another database's card tags into this one, newer winning. */
export function mergeCardTags(db: RawDatabase, remote: RawDatabase): void {
  const rows: SqlJsValue[][] = [];
  try {
    const read = remote.prepare("SELECT flashcard_id, tag, present, modified FROM card_tags");
    try {
      while (read.step()) rows.push(read.get());
    } finally {
      read.free();
    }
  } catch {
    // The other copy predates card tags.
    return;
  }
  for (const row of rows) db.run(UPSERT_CARD_TAG_SQL, row);
}
