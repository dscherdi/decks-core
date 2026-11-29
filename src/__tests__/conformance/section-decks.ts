import { generateFlashcardId } from "../../utils/hash";
import type { IDatabaseService, ParseOptions } from "../../index";
import { type ConformanceHost, testDeck } from "./harness";

async function sync(
  db: IDatabaseService,
  deckId: string,
  content: string,
  parse: ParseOptions,
  refuseEmptyResult?: boolean
): Promise<{ skippedEmptyParse?: boolean }> {
  const deck = await db.getDeckWithProfile(deckId);
  if (!deck) throw new Error(`no deck ${deckId}`);
  return await db.syncFlashcardsForDeck({
    deckId,
    deckName: deck.name,
    deckFilepath: deck.filepath,
    deckConfig: deck.profile,
    fileContent: content,
    parseOptions: parse,
    refuseEmptyResult,
  });
}

/** A deck tag on a heading limits the deck to that heading's section, on every surface. */
export function describeSectionDecks(host: ConformanceHost): void {
  describe(`section decks (${host.label})`, () => {
    let db: IDatabaseService;
    let deckId: string;
    const scoped: ParseOptions = { headerLevels: 2, cloze: true, baseTag: "#decks" };

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ filepath: "Sections.md" }));
    });
    afterEach(async () => {
      await host.close(db);
    });

    it("keeps only the tagged sections' cards", async () => {
      const note = "## Before\nb\n# Part #decks\n## In\ni\n# After\n## Out\no\n";
      await sync(db, deckId, note, { headerLevels: 2, cloze: true });
      expect(await db.getFlashcardsByDeck(deckId)).toHaveLength(3);

      await sync(db, deckId, note, scoped);
      const left = await db.getFlashcardsByDeck(deckId);
      expect(left.map((c) => [c.id, c.breadcrumb])).toEqual([[generateFlashcardId("In"), "Part"]]);
    });

    it("keeps the cards when an unchanged note's scope parses to nothing", async () => {
      const before = "## A\na\n";
      await sync(db, deckId, before, scoped);
      const empty = "## A\na\n# Part #decks\n";
      const result = await sync(db, deckId, empty, scoped, true);
      expect(result.skippedEmptyParse).toBe(true);
      expect(await db.getFlashcardsByDeck(deckId)).toHaveLength(1);
    });
  });
}
