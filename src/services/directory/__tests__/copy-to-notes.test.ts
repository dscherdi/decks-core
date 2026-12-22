import type { Database } from "sql.js";
import { planAnkiLibraryPackages } from "../../migration/anki/AnkiLibraryPackager";
import type { AnkiParsedCard, AnkiScheduling } from "../../migration/anki/AnkiTypes";
import { FlashcardSynchronizer } from "../../FlashcardSynchronizer";
import { parseTemplateFile } from "../../templates/TemplateFileParser";
import { getDirectoryDeck, loadDirectoryCards, loadDirectoryTemplates } from "../DirectoryStore";
import { storeOwnPackage } from "../own-package";
import { finishLibraryCopy, LibraryCopyError, noteCardIdFor, planLibraryCopy } from "../copy-to-notes";
import { card, mainDb, rows } from "./helpers";

const NOW = "2026-12-17T10:00:00.000Z";
const LATER = "2026-12-17T11:00:00.000Z";
const IMG = "c".repeat(64);
const NEW: AnkiScheduling = { type: 0, queue: 0, due: 0, ivl: 0, factor: 0, reps: 0, lapses: 0, data: "{}" };

function anki(partial: Partial<AnkiParsedCard>): AnkiParsedCard {
  return {
    noteId: 1,
    cardId: 10,
    ord: 0,
    kind: partial.isCloze ? "cloze" : "basic",
    isCloze: false,
    deckName: "Anatomy",
    front: "Front",
    back: "Back",
    notes: "",
    media: [],
    scheduling: NEW,
    ...partial,
  };
}

function collection(): AnkiParsedCard[] {
  const sentence = "The ==heart== pumps ==blood==.";
  const long = "Valves\n\nThe ==mitral== valve\nsits left of the ==tricuspid== one.";
  const occlusion = (cardId: number, maskId: string): AnkiParsedCard =>
    anki({
      noteId: 5,
      cardId,
      kind: "occlusion",
      front: "![[heart.png]]",
      back: "",
      imageRef: "[[heart.png]]",
      imagePath: "heart.png",
      maskId,
      masks: [
        { id: "m1", x: 10, y: 20, w: 15, h: 8, answer: "aorta" },
        { id: "m2", x: 50, y: 30, w: 12, h: 6, answer: "" },
      ],
      media: ["heart.png"],
    });
  return [
    anki({ front: "Pulse", back: "Beats per minute ![[heart.png]]", notes: "Measured at rest" }),
    anki({ noteId: 2, cardId: 11, front: "Vein", back: "Carries blood to the heart", tableLayout: true }),
    anki({ noteId: 3, cardId: 12, ord: 0, isCloze: true, front: sentence, back: sentence, clozeBody: sentence, clozeText: "heart", clozeOrder: 0 }),
    anki({ noteId: 3, cardId: 13, ord: 1, isCloze: true, front: sentence, back: sentence, clozeBody: sentence, clozeText: "blood", clozeOrder: 1 }),
    anki({ noteId: 4, cardId: 14, ord: 0, isCloze: true, front: long, back: long, clozeBody: long, clozeText: "mitral", clozeOrder: 0 }),
    anki({ noteId: 4, cardId: 15, ord: 1, isCloze: true, front: long, back: long, clozeBody: long, clozeText: "tricuspid", clozeOrder: 1 }),
    anki({
      noteId: 6,
      cardId: 16,
      kind: "template",
      front: "Atrium",
      back: "upper chamber",
      templateTag: "anki-tpl/organ-0",
      templateRow: { headers: ["Term", "Meaning"], cells: ["Atrium", "upper chamber"] },
    }),
    occlusion(17, "m1"),
    occlusion(18, "m2"),
  ];
}

async function storedPackage(db: Database) {
  const [pkg] = planAnkiLibraryPackages(collection(), [
    {
      tag: "anki-tpl/organ-0",
      relativePath: "organ-0.md",
      content: "---\ntags:\n  - anki-tpl/organ-0\n---\n\n```decks-md-front\n{{Term}}\n```\n\n```decks-md-back\n{{Meaning}}\n```\n",
    },
  ], {
    title: "Anatomy",
    publisher: { id: "u-abcdefghij", name: "" },
    collectionKey: "1",
    profile: null,
    media: new Map([["heart.png", { sha256: IMG, ext: "png", mime: "image/png", size: 10 }]]),
    generator: "test",
  });
  const { deckId } = storeOwnPackage(db, pkg.input, NOW);
  return { deckId, record: getDirectoryDeck(db, deckId)! };
}

/** Write a planned note into the database as a note sync would. */
function syncNote(db: Database, path: string, content: string): string {
  const deckId = `deck_${path.length}`;
  db.run(
    "INSERT INTO decks (id, name, filepath, tag, profile_id, created, modified) VALUES (?, ?, ?, '#flashcards', 'profile_default', ?, ?)",
    [deckId, path, path, NOW, NOW]
  );
  new FlashcardSynchronizer(db).syncFlashcardsForDeck({
    deckId,
    deckName: path,
    deckFilepath: path,
    fileContent: content,
    parseOptions: { headerLevels: [2], cloze: true, exam: false },
  });
  return deckId;
}

describe("planLibraryCopy", () => {
  let db: Database;
  beforeEach(async () => {
    db = await mainDb();
  });

  it("writes a note whose cards sync to the planned ids, media and templates moved to the folder", async () => {
    const { deckId } = await storedPackage(db);
    const cards = loadDirectoryCards(db, deckId);
    const plan = planLibraryCopy([{ title: "Anatomy", cards }], loadDirectoryTemplates(db, deckId), {
      folder: "Biology",
      deckTag: "#flashcards",
      headerLevel: 2,
    });
    expect(plan.notes.map((note) => note.path)).toEqual(["Biology/Anatomy.md"]);
    expect(plan.links).toHaveLength(cards.length);
    expect(plan.media).toEqual([{ sha256: IMG, ext: "png" }]);
    expect(plan.mediaFolder).toBe("Biology/media");
    const note = plan.notes[0].content;
    expect(note).toContain("tags:\n  - flashcards");
    expect(note).toContain(`![[Biology/media/${IMG}.png]]`);
    expect(note).not.toContain("![[media/");
    expect(plan.templates.map((file) => file.name)).toEqual(["organ-0.md"]);
    expect(parseTemplateFile(plan.templates[0].content)?.front?.template).toBe("{{Term}}");

    const noteDeck = syncNote(db, plan.notes[0].path, note);
    const synced = rows(db, "SELECT id FROM flashcards WHERE deck_id = ?", [noteDeck]).map((row) => String(row.id));
    expect(synced.sort()).toEqual(plan.links.map((link) => link.to).sort());
    // Token-carried cards take ids derived from their library id.
    const pulse = cards.find((item) => item.front === "Pulse")!;
    expect(plan.links.find((link) => link.from === pulse.id)?.to).toBe(noteCardIdFor(pulse.id));
  });

  it("copies cloze notes that share a question and a first line", () => {
    const question = "Asymptotes of a plane curve";
    const one = "If ==x tends to infinity==,\n\nthe curve has a ==horizontal== asymptote.";
    const two = "If ==x tends to infinity==,\n\nthe curve has a ==parabolic== branch.";
    const cloze = (noteId: number, cardId: number, body: string, text: string, order: number): AnkiParsedCard =>
      anki({ noteId, cardId, ord: order, isCloze: true, front: question, back: body, clozeBody: body, clozeText: text, clozeOrder: order });
    const [pkg] = planAnkiLibraryPackages(
      [cloze(1, 10, one, "x tends to infinity", 0), cloze(1, 11, one, "horizontal", 1), cloze(2, 12, two, "x tends to infinity", 0), cloze(2, 13, two, "parabolic", 1)],
      [],
      { title: "Curves", publisher: { id: "u-abcdefghij", name: "" }, collectionKey: "2", profile: null, media: new Map(), generator: "test" }
    );
    const { deckId } = storeOwnPackage(db, pkg.input, NOW);
    const cards = loadDirectoryCards(db, deckId);
    const plan = planLibraryCopy([{ title: "Curves", cards }], [], { folder: "Maths", deckTag: "#flashcards", headerLevel: 2 });
    expect(plan.links).toHaveLength(cards.length);
    const noteDeck = syncNote(db, plan.notes[0].path, plan.notes[0].content);
    const synced = rows(db, "SELECT id FROM flashcards WHERE deck_id = ?", [noteDeck]).map((row) => String(row.id));
    for (const link of plan.links) expect(synced).toContain(link.to);
  });

  describe("a package made while every highlight in a code block counted", () => {
    const ref = "u-abcdefghij/x";
    const code = "```\nget==Name==(==id==)\nok = a == b\n```";
    const cloze = (id: string, front: string, back: string, text: string, order: number, cells?: string[]) =>
      card(ref, id, front, back, {
        type: "cloze",
        clozeText: text,
        clozeOrder: order,
        templateRow: cells ? { headers: ["Text", "Extra"], cells } : null,
      });
    const copy = (cards: ReturnType<typeof cloze>[]) => {
      const plan = planLibraryCopy([{ title: "Code", cards }], [], { folder: "Code", deckTag: "#d", headerLevel: 2 });
      const deckId = syncNote(db, plan.notes[0].path, plan.notes[0].content);
      const synced = rows(db, "SELECT id, type, front, back, cloze_text, cloze_order FROM flashcards WHERE deck_id = ?", [deckId]);
      const target = new Map(plan.links.map((link) => [link.from, link.to]));
      return { plan, cardFor: (from: string) => synced.find((row) => row.id === target.get(from)) };
    };

    it("copies every card under a heading, one no note can blank with its own blank", () => {
      const back = `${code}\n\nThe name is ==text==.`;
      const cards = [
        cloze("ccard_a", "Call", back, "Name", 0),
        cloze("ccard_b", "Call", back, "id", 1),
        cloze("ccard_c", "Call", back, "text", 2),
      ];
      const { plan, cardFor } = copy(cards);

      expect(plan.links.map((link) => link.from).sort()).toEqual(cards.map((c) => c.id).sort());
      expect(cardFor(cards[0].id)).toMatchObject({
        type: "table",
        front: "Call\n\n```\nget[...](id)\nok = a == b\n```\n\nThe name is text.",
        back: "```\nget==Name==(id)\nok = a == b\n```\n\nThe name is text.",
      });
      expect(cardFor(cards[1].id)).toMatchObject({ type: "cloze", cloze_text: "id", cloze_order: 0 });
      expect(cardFor(cards[2].id)).toMatchObject({ type: "cloze", cloze_text: "text", cloze_order: 1 });
    });

    it("copies every card of a table row", () => {
      const text = `${code}\nThe name is ==text==.`;
      const cells = [text, "more"];
      const cards = [
        cloze("ccard_a", text, text, "Name", 0, cells),
        cloze("ccard_b", text, text, "id", 1, cells),
        cloze("ccard_c", text, text, "text", 2, cells),
      ];
      const { plan, cardFor } = copy(cards);

      expect(plan.links).toHaveLength(3);
      expect(cardFor(cards[0].id)).toMatchObject({ type: "table", front: "```\nget[...](id)\nok = a == b\n```\nThe name is text." });
      expect(cardFor(cards[1].id)).toMatchObject({ type: "cloze", cloze_text: "id", cloze_order: 0 });
      expect(cardFor(cards[2].id)).toMatchObject({ type: "cloze", cloze_text: "text", cloze_order: 1 });
    });
  });

  it("names each deck's note by its path and keeps two decks apart", () => {
    const ref = "u-abcdefghij/x";
    const plan = planLibraryCopy(
      [
        { title: "Nouns › Animals", cards: [card(ref, "card_a", "perro", "dog")] },
        { title: "Verbs", cards: [card(ref, "card_b", "comer", "eat")] },
      ],
      [],
      { folder: "Spanish", deckTag: "flashcards", headerLevel: 3 }
    );
    expect(plan.notes.map((note) => note.path)).toEqual(["Spanish/Nouns/Animals.md", "Spanish/Verbs.md"]);
    expect(plan.notes[1].content).toContain("### comer");
  });

  it("refuses card types it can't write yet", () => {
    const ref = "u-abcdefghij/x";
    const exam = card(ref, "card_q", "Which?", "- [x] this\n- [ ] that", { type: "multiple-choice" });
    expect(() => planLibraryCopy([{ title: "Quiz", cards: [exam] }], [], { folder: "Q", deckTag: "#d", headerLevel: 2 })).toThrow(
      LibraryCopyError
    );
  });
});

describe("finishLibraryCopy", () => {
  it("moves history and scheduling onto the note cards, then removes the package", async () => {
    const db = await mainDb();
    const { deckId } = await storedPackage(db);
    const cards = loadDirectoryCards(db, deckId);
    const plan = planLibraryCopy([{ title: "Anatomy", cards }], [], { folder: "Biology", deckTag: "#flashcards", headerLevel: 2 });
    const reviewed = plan.links[0];
    db.run("UPDATE flashcards SET state = 'review', stability = 9, last_reviewed = ? WHERE id = ?", [NOW, reviewed.from]);
    db.run(
      `INSERT INTO review_logs (id, flashcard_id, last_reviewed_at, shown_at, reviewed_at, rating, rating_label,
         time_elapsed_ms, old_state, old_repetitions, old_lapses, old_stability, old_difficulty, new_state,
         new_repetitions, new_lapses, new_stability, new_difficulty, old_interval_minutes, new_interval_minutes,
         old_due_at, new_due_at, elapsed_days, retrievability, request_retention, profile, maximum_interval_days,
         min_minutes, fsrs_weights_version, scheduler_version, content_hash)
       VALUES ('log_1', ?, ?, ?, ?, 3, 'good', 0, 'new', 0, 0, 0, 5, 'review', 1, 0, 9, 5, 0, 1440, ?, ?, 0, 1, 0.9,
         'STANDARD', 36500, 1, 'v', '1', 'h')`,
      [reviewed.from, NOW, NOW, NOW, NOW, NOW]
    );
    db.run("INSERT INTO card_state_overlays (flashcard_id, suspended_at, buried_until, modified) VALUES (?, ?, NULL, ?)", [
      reviewed.from,
      NOW,
      NOW,
    ]);
    syncNote(db, plan.notes[0].path, plan.notes[0].content);

    const result = finishLibraryCopy(db, deckId, plan.links, LATER);
    expect(result).toEqual({ moved: 1, removed: true });
    expect(rows(db, "SELECT flashcard_id FROM review_logs WHERE id = 'log_1'")[0].flashcard_id).toBe(reviewed.to);
    const moved = rows(db, "SELECT state, stability, suspended_at FROM flashcards WHERE id = ?", [reviewed.to])[0];
    expect(moved).toEqual({ state: "review", stability: 9, suspended_at: NOW });
    expect(rows(db, "SELECT flashcard_id FROM card_state_overlays")).toEqual([{ flashcard_id: reviewed.to }]);
    expect(getDirectoryDeck(db, deckId)?.removedAt).toBe(LATER);
    expect(rows(db, "SELECT COUNT(*) AS n FROM flashcards WHERE id = ?", [reviewed.from])[0].n).toBe(0);
  });
});
