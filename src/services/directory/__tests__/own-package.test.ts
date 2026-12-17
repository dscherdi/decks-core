import type { Database } from "sql.js";
import { AnkiDeckRenderer } from "../../migration/anki/AnkiDeckRenderer";
import { AnkiHistoryImporter, type AnkiHistoryDb } from "../../migration/anki/AnkiHistoryImporter";
import { ankiLibraryTitle, planAnkiLibraryPackages, type AnkiLibraryOptions } from "../../migration/anki/AnkiLibraryPackager";
import type { AnkiTemplateFile } from "../../migration/anki/AnkiTemplateExporter";
import type { AnkiParsedCard, AnkiScheduling } from "../../migration/anki/AnkiTypes";
import { DEFAULT_DECK_PROFILE, type DeckProfile, type Flashcard, type ReviewLog } from "../../../database/types";
import type { SqlJsValue } from "../../../database/sql-types";
import {
  directoryPackageLabel,
  directoryPackageSource,
  getDirectoryDeck,
  isOwnDirectoryPackage,
  loadDirectoryCards,
  loadDirectoryTemplates,
} from "../DirectoryStore";
import { deriveDirectoryCardId, directoryDeckId } from "../ids";
import { MAX_PACKAGE_DECKS, parseDpkgManifest, type DpkgMediaEntry } from "../manifest";
import { parsedCardIds, storeOwnPackage } from "../own-package";
import { FlashcardParser } from "../../FlashcardParser";
import { encodeAnchorValue } from "../../../utils/anchors";
import { mainDb, rows } from "./helpers";

const NOW = "2026-12-17T10:00:00.000Z";
const SHA = "a".repeat(64);
const NEW: AnkiScheduling = { type: 0, queue: 0, due: 0, ivl: 0, factor: 0, reps: 0, lapses: 0, data: "{}" };

function anki(partial: Partial<AnkiParsedCard>): AnkiParsedCard {
  return {
    noteId: 1,
    cardId: 10,
    ord: 0,
    kind: partial.isCloze ? "cloze" : "basic",
    isCloze: false,
    deckName: "Spanish",
    front: "Front",
    back: "Back",
    notes: "",
    media: [],
    scheduling: NEW,
    ...partial,
  };
}

const profile: DeckProfile = { ...DEFAULT_DECK_PROFILE, id: "profile_default", name: "Default", created: NOW, modified: NOW };

function options(media: Record<string, DpkgMediaEntry> = {}): AnkiLibraryOptions {
  return {
    title: "Spanish",
    publisher: { id: "u-abcdefghij", name: "" },
    collectionKey: "1700000000000",
    profile,
    media: new Map(Object.entries(media)),
    generator: "test",
  };
}

function collection(): AnkiParsedCard[] {
  const sentence = "El ==perro== come ==pan==.";
  return [
    anki({ front: "hola", back: "hello ![[hola.mp3]]", media: ["hola.mp3"] }),
    anki({ noteId: 2, cardId: 11, front: "adiós", back: "goodbye" }),
    anki({ noteId: 3, cardId: 12, ord: 0, isCloze: true, front: sentence, back: sentence, clozeBody: sentence, clozeText: "perro", clozeOrder: 0 }),
    anki({ noteId: 3, cardId: 13, ord: 1, isCloze: true, front: sentence, back: sentence, clozeBody: sentence, clozeText: "pan", clozeOrder: 1 }),
    anki({
      noteId: 4,
      cardId: 14,
      kind: "template",
      front: "gato",
      back: "cat",
      templateTag: "anki-tpl/vocab-0",
      templateRow: { headers: ["Word", "Meaning", "Audio"], cells: ["gato", "cat", "![[gato.mp3]]"] },
      media: ["gato.mp3"],
    }),
  ];
}

const media = {
  "hola.mp3": { sha256: SHA, ext: "mp3", mime: "audio/mpeg", size: 3 },
  "gato.mp3": { sha256: "b".repeat(64), ext: "mp3", mime: "audio/mpeg", size: 4 },
};

const templates: AnkiTemplateFile[] = [
  {
    tag: "anki-tpl/vocab-0",
    relativePath: "vocab-0.md",
    content: "---\ntags:\n  - anki-tpl/vocab-0\n---\n\n```decks-md-front\n{{Word}}\n```\n\n```decks-md-back\n{{Meaning}} ![[logo.png]]\n```\n",
  },
  { tag: "anki-tpl/unused-0", relativePath: "unused-0.md", content: "```decks-md-front\n{{X}}\n```\n" },
];

describe("planAnkiLibraryPackages", () => {
  it("builds one package with derived ids, packaged media and the templates its cards bind", () => {
    const cards = collection();
    const [pkg] = planAnkiLibraryPackages(cards, templates, options(media));
    expect(pkg.input.origin).toBe("anki");
    expect(pkg.input.decks).toHaveLength(1);
    expect(pkg.input.decks[0].key).toBe("");
    const ids = pkg.input.decks[0].cards.map((card) => card.id).sort();
    const expected = cards.map((card) => deriveDirectoryCardId(pkg.ref, AnkiDeckRenderer.decksCardId(card))).sort();
    expect(ids).toEqual(expected);

    const hola = pkg.input.decks[0].cards.find((card) => card.front === "hola");
    expect(hola?.back).toBe(`hello ![[media/${SHA}.mp3]]`);
    const gato = pkg.input.decks[0].cards.find((card) => card.front === "gato");
    expect(gato?.templateRow?.cells[2]).toBe(`![[media/${"b".repeat(64)}.mp3]]`);
    expect(pkg.input.media.map((entry) => entry.sha256).sort()).toEqual([SHA, "b".repeat(64)]);
    expect(pkg.input.templates.map((template) => template.id)).toEqual(["vocab-0"]);
    expect(pkg.unresolved).toEqual(["logo.png"]);
    expect(pkg.input.profiles).toHaveLength(1);
    expect(pkg.input.decks[0].profile).toBe(pkg.input.profiles[0].key);
  });

  it("gives each Anki deck a key and a title below their shared path", () => {
    const cards = [
      anki({ deckName: "Spanish::Verbs", front: "comer" }),
      anki({ noteId: 2, cardId: 11, deckName: "Spanish::Nouns::Animals", front: "perro" }),
    ];
    const [pkg] = planAnkiLibraryPackages(cards, [], options());
    expect(pkg.input.decks.map((deck) => [deck.key, deck.title])).toEqual([
      ["spanish-nouns-animals", "Nouns › Animals"],
      ["spanish-verbs", "Verbs"],
    ]);
  });

  it("splits a collection above the deck limit over numbered packages", () => {
    const cards = Array.from({ length: MAX_PACKAGE_DECKS + 5 }, (_, i) =>
      anki({ noteId: i + 1, cardId: i + 100, deckName: `Big::Deck ${String(i).padStart(3, "0")}`, front: `f${i}` })
    );
    const packages = planAnkiLibraryPackages(cards, [], { ...options(), title: "Big" });
    expect(packages.map((pkg) => pkg.input.decks.length)).toEqual([MAX_PACKAGE_DECKS, 5]);
    expect(packages.map((pkg) => pkg.input.title)).toEqual(["Big", "Big (2)"]);
    expect(new Set(packages.map((pkg) => pkg.ref)).size).toBe(2);
  });

  it("names the package after the one top-level deck, else the file", () => {
    expect(ankiLibraryTitle(["Spanish::Verbs", "Spanish"], "export.apkg")).toBe("Spanish");
    expect(ankiLibraryTitle(["A", "B::C"], "My decks.apkg")).toBe("My decks");
  });
});

describe("storeOwnPackage", () => {
  let db: Database;
  beforeEach(async () => {
    db = await mainDb();
  });

  it("stores the package and builds its working rows, labelled as the user's own", () => {
    const [pkg] = planAnkiLibraryPackages(collection(), templates, options(media));
    const result = storeOwnPackage(db, pkg.input, NOW);
    const record = getDirectoryDeck(db, result.deckId);
    expect(record?.publisher).toBe("u-abcdefghij");
    expect(record && isOwnDirectoryPackage(record)).toBe(true);
    expect(record && directoryPackageLabel(record)).toBe("Spanish");
    expect(record && directoryPackageSource(record)).toBe("imported from Anki");
    expect(record && parseDpkgManifest(record.manifestJson).media).toHaveLength(2);
    const working = rows(db, "SELECT id FROM flashcards WHERE deck_id = ?", [result.deckId]).map((row) => row.id);
    expect(working.sort()).toEqual(pkg.input.decks[0].cards.map((card) => card.id).sort());
    expect(loadDirectoryTemplates(db, result.deckId).map((template) => template.tags)).toEqual([["#anki-tpl/vocab-0"]]);
  });

  it("replaces an earlier import of the same collection and keeps scheduling", () => {
    const first = planAnkiLibraryPackages(collection(), [], options(media))[0];
    const { deckId } = storeOwnPackage(db, first.input, NOW);
    const id = first.input.decks[0].cards[0].id;
    db.run("UPDATE flashcards SET state = 'review', stability = 12 WHERE id = ?", [id]);
    const again = planAnkiLibraryPackages(collection().slice(0, 2), [], options(media))[0];
    const result = storeOwnPackage(db, again.input, "2026-12-18T10:00:00.000Z");
    expect(result.deckId).toBe(deckId);
    expect(result.manifest.version).toBe(2);
    expect(loadDirectoryCards(db, deckId)).toHaveLength(2);
    expect(rows(db, "SELECT stability FROM flashcards WHERE id = ?", [id])[0].stability).toBe(12);
  });

  it("refuses a package that repeats a card id", () => {
    const [pkg] = planAnkiLibraryPackages(collection(), [], options(media));
    const cards = pkg.input.decks[0].cards;
    const broken = { ...pkg.input, decks: [{ ...pkg.input.decks[0], cards: [...cards, cards[0]] }] };
    expect(() => storeOwnPackage(db, broken, NOW)).toThrow(/repeats a card id/);
  });
});

describe("parsedCardIds", () => {
  it("takes a token's id, else the content id, as a sync does", () => {
    const value = encodeAnchorValue("a", ["card_abc123"]);
    const parsed = FlashcardParser.parseFlashcardsFromContent(
      `## Same\n\none\n\n## Same\n\ntwo\n%%dk:h:${value}%%\n\n## Same\n\nthree\n`,
      { headerLevels: [2], cloze: true, exam: false }
    );
    const ids = parsedCardIds(parsed);
    expect(ids[1]).toBe("card_abc123");
    // Same fronts are one card by their content id, as two notes of one front are.
    expect(ids[0]).toBe(ids[2]);
    expect(ids[0]).not.toBe("card_abc123");
  });
});

/** Logs and rows in memory; rows exist for the library ids only. */
class LibraryHistoryDb implements AnkiHistoryDb {
  logs = new Map<string, ReviewLog>();
  updates: Array<{ id: string; updates: Partial<Flashcard> }> = [];
  constructor(private ids: Set<string>) {}
  insertReviewLog(log: ReviewLog): Promise<void> {
    this.logs.set(log.id, log);
    return Promise.resolve();
  }
  getReviewLogById(id: string): Promise<ReviewLog | null> {
    return Promise.resolve(this.logs.get(id) ?? null);
  }
  batchUpdateFlashcards(updates: Array<{ id: string; updates: Partial<Flashcard> }>): Promise<void> {
    this.updates.push(...updates);
    return Promise.resolve();
  }
  querySql<T>(_sql: string, params: SqlJsValue[]): Promise<T[]> {
    const found = params.filter((id): id is string => typeof id === "string" && this.ids.has(id));
    return Promise.resolve(
      found.map((id) => ({
        id, state: "new", due_date: NOW, interval: 0, repetitions: 0, difficulty: 5, stability: 0, lapses: 0,
        last_reviewed: null, own_reviewed_at: null,
      })) as T[]
    );
  }
}

describe("Anki history into the library", () => {
  it("keys the state and the review timeline to the library ids", async () => {
    const reviewed = anki({ front: "hola", scheduling: { ...NEW, type: 2, queue: 2, ivl: 10, reps: 3, factor: 2500 } });
    const [pkg] = planAnkiLibraryPackages([reviewed], [], options());
    const libraryId = pkg.input.decks[0].cards[0].id;
    const db = new LibraryHistoryDb(new Set([libraryId]));
    await AnkiHistoryImporter.importHistory(
      db,
      [{ deckId: directoryDeckId(pkg.ref), profileFsrs: { requestRetention: 0.9, profile: "STANDARD" }, cards: pkg.ankiCards, cardIdOf: (id) => deriveDirectoryCardId(pkg.ref, id) }],
      { revlogByCard: new Map([[reviewed.cardId, [{ id: Date.parse(NOW), cid: reviewed.cardId, ease: 3, ivl: 10, lastIvl: 3, factor: 2500 }]]]) },
      new Date(NOW)
    );
    expect([...db.logs.values()].every((log) => log.flashcardId === libraryId)).toBe(true);
    expect(db.logs.size).toBe(2);
    expect(db.updates.map((update) => update.id)).toEqual([libraryId]);
  });
});
