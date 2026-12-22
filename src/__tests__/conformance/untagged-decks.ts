import type { FilterDefinition, IDatabaseService } from "../../index";
import { UNTAGGED } from "../../services/untagged-decks";
import { type ConformanceHost, syncNote, testDeck } from "./harness";

const NOTE = "## One #topic\n\nFirst.\n\n## Two\n\nSecond.\n";

/** A deck whose note lost the deck tag is left out everywhere, and comes back as it was with the tag. */
export function describeUntaggedDecks(host: ConformanceHost): void {
  describe(`untagged decks (${host.label})`, () => {
    let db: IDatabaseService;
    let deckId: string;
    let ids: string[];

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ filepath: "/test/untagged.md" }));
      await syncNote(db, deckId, NOTE);
      ids = (await db.getFlashcardsByDeck(deckId)).map((card) => card.id);
    });
    afterEach(async () => {
      await host.close(db);
    });

    async function reach(): Promise<Record<string, boolean>> {
      const cards = new Set(ids);
      const definition: FilterDefinition = { version: 1, logic: "AND", rules: [] };
      const filter = await db.createCustomDeck(`Filter ${Math.random()}`, "filter", JSON.stringify(definition));
      return {
        decks: (await db.getAllDecks()).some((deck) => deck.id === deckId),
        profiles: (await db.getAllDecksWithProfiles()).some((deck) => deck.id === deckId),
        stats: (await db.getDeckCardStatsBatch()).some((stats) => stats.deckId === deckId),
        cards: (await db.getAllFlashcards()).some((card) => cards.has(card.id)),
        tags: (await db.getAllFlashcardTags()).some((tag) => tag.includes("topic")),
        filter: (await db.getFlashcardsForCustomDeck(filter)).some((card) => cards.has(card.id)),
      };
    }

    it("are left out until the tag returns, with their cards kept", async () => {
      const everywhere = { decks: true, profiles: true, stats: true, cards: true, tags: true, filter: true };
      const nowhere = { decks: false, profiles: false, stats: false, cards: false, tags: false, filter: false };
      expect(await reach()).toEqual(everywhere);
      await db.executeSql("UPDATE flashcards SET state = 'review', stability = 30, repetitions = 3 WHERE id = ?", [ids[0]]);

      await db.updateDeck(deckId, { tag: UNTAGGED });
      expect(await reach()).toEqual(nowhere);
      expect(await db.countTotalCards(deckId)).toBe(2);
      expect((await db.getDeckByFilepath("/test/untagged.md"))?.id).toBe(deckId);
      expect((await db.getAllDeckSyncMeta()).some((deck) => deck.id === deckId)).toBe(true);

      await db.updateDeck(deckId, { tag: "#decks/back" });
      expect(await reach()).toEqual(everywhere);
      expect((await db.getFlashcardById(ids[0]))?.stability).toBe(30);
    });

    it("keep the cards that were picked by hand for a custom deck", async () => {
      const picked = await db.createCustomDeck("Picked");
      await db.addCardsToCustomDeck(picked, ids);
      await db.updateDeck(deckId, { tag: UNTAGGED });
      expect(await db.getFlashcardsForCustomDeck(picked)).toHaveLength(2);
    });
  });
}
