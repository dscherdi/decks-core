import { AnchorStamper } from "../AnchorStamper";
import { FlashcardParser } from "../FlashcardParser";
import { contentCardId } from "../FlashcardSynchronizer";
import type { NoteAccess } from "../NoteAccess";
import type { IDatabaseService } from "../../database/DatabaseService.interface";
import type { Flashcard } from "../../database/types";
import { cardIdForKey, decodeAnchorValue, encodeAnchorValue } from "../../utils/anchors";

const PATH = "Python.md";
const CODE = "```python\nif a == b and b == c:\n    pass\n```";
const now = "2026-12-01T00:00:00.000Z";

function cardsOf(content: string): Flashcard[] {
  return FlashcardParser.parseFlashcardsFromContent(content, 2, undefined, true).map((parsed) => ({
    id: contentCardId(parsed),
    deckId: "deck_1",
    front: parsed.front,
    back: parsed.back,
    type: parsed.type,
    sourceFile: PATH,
    contentHash: "hash",
    breadcrumb: parsed.breadcrumb,
    notes: parsed.notes,
    tags: parsed.tags,
    hint: "",
    clozeText: parsed.clozeText ?? null,
    clozeOrder: parsed.clozeOrder ?? null,
    sourceNodeId: null,
    edgeId: null,
    templateRow: parsed.templateRow ?? null,
    anchor: parsed.anchorKey ?? null,
    state: "new",
    dueDate: now,
    interval: 0,
    repetitions: 0,
    difficulty: 5,
    stability: 0,
    lapses: 0,
    lastReviewed: null,
    suspendedAt: null,
    buriedUntil: null,
    created: now,
    modified: now,
  }));
}

async function stamp(content: string, cards: Flashcard[], stamped = true): Promise<string> {
  const files: Record<string, string> = { [PATH]: content };
  const notes: NoteAccess = {
    read: async (path) => files[path] ?? null,
    process: async (path, edit) => {
      files[path] = edit(files[path]);
    },
    mtime: async () => 1,
    readProperty: async () => null,
    writeProperty: async () => {},
  };
  const db: Pick<
    IDatabaseService,
    | "getAnchorBinding"
    | "insertAnchorBindings"
    | "setFlashcardAnchor"
    | "getFlashcardById"
    | "getDeckLastSyncedMtime"
    | "setDeckLastSyncedMtime"
  > = {
    getAnchorBinding: async () => null,
    insertAnchorBindings: async () => {},
    setFlashcardAnchor: async () => {},
    getFlashcardById: async () => null,
    getDeckLastSyncedMtime: async () => 0,
    setDeckLastSyncedMtime: async () => {},
  };
  const { outcomes } = await new AnchorStamper(notes, db as IDatabaseService).stampFileBatch(PATH, cards);
  expect(outcomes.map((outcome) => outcome.ok)).toEqual(cards.map(() => stamped));
  return files[PATH];
}

const resolvedIds = (content: string): (string | null)[] => cardsOf(content).map((card) => cardIdForKey(card.anchor ?? ""));

describe("AnchorStamper around code blocks", () => {
  it("stamps the heading card and takes back the token an earlier review left in the code", async () => {
    const stray = `%%dk:c:${encodeAnchorValue("p", ["ccard_stray"])}%%`;
    const note = `## Q\n\n${CODE.replace("== c:", `== c: ${stray}`)}\n`;
    const [card] = cardsOf(note);
    expect(card).toMatchObject({ type: "header-paragraph", back: CODE });

    const stamped = await stamp(note, [card]);

    expect(stamped).toContain(CODE);
    expect(stamped).not.toContain(stray);
    expect(resolvedIds(stamped)).toEqual([card.id]);
  });

  it("gives deletions after a code block the ids their content derives", async () => {
    const note = `## Q\n\n${CODE}\n\nThen ==two== and ==three==.\n`;
    const cards = cardsOf(note);

    expect(resolvedIds(await stamp(note, [cards[1]]))).toEqual(cards.map((card) => card.id));
  });

  it("leaves the code block's place in a row token empty", async () => {
    const cell = `${CODE}\nThen ==two==.`.replace(/\n/g, "<br>");
    const note = `## Q\n\n| Front |\n| --- |\n| ${cell} |\n`;
    const [card] = cardsOf(note);
    expect(card).toMatchObject({ type: "cloze", clozeText: "two", clozeOrder: 0 });

    const stamped = await stamp(note, [card]);

    const value = /%%dk:t:([a-z0-9]+)%%/.exec(stamped)?.[1] ?? "";
    expect(decodeAnchorValue(value)?.ids).toEqual([null, card.id]);
    expect(resolvedIds(stamped)).toEqual([card.id]);
  });

  it("writes no token into code, and leaves one a review wrote on a deletion there", async () => {
    const code = "```python\nx = ==5==\ny = ==6==\n```";
    const note = `## Q\n\n${code}\n\nThen ==two==.\n`;
    const [five, , two] = cardsOf(note);
    expect(await stamp(note, [five], false)).toBe(note);

    const kept = note.replace("==5==", `==5== %%dk:c:${encodeAnchorValue("p", [five.id])}%%`);
    const stamped = await stamp(kept, [two]);
    expect(resolvedIds(stamped)).toEqual([five.id, null, two.id]);
  });
});
