import { loadDeckForecasts, loadDeckLateCounts } from "../../services/DeckNumbers";
import { Scheduler } from "../../services/Scheduler";
import { StatisticsService } from "../../services/StatisticsService";
import { applyOp } from "../../services/SyncLog.handlers";
import { countDueSinceArchived } from "../../services/deck-archive";
import { TagGroupService } from "../../services/TagGroupService";
import { DEFAULT_SETTINGS } from "../../settings";
import type { CustomDeckGroup, FilterDefinition, IDatabaseService, ILogger, SyncLogEntry } from "../../index";
import { type ConformanceHost, syncNote, testDeck } from "./harness";

const NOTE = "## One\n\nFirst.\n\n## Two\n\nSecond.\n\n## Three\n\nThird.\n";
const quiet: ILogger = { debug: () => {}, error: () => {} };
const DAY = 86_400_000;

function archiveEntry(deckId: string, archivedAt: string | null, at: string): SyncLogEntry {
  return { hlc: [Date.parse(at), 0, "remote-dev"], s: 1, v: 1, o: "deck_archive", p: { deckId, archivedAt, at } };
}

/** An archived deck rests: nothing of it is studied, its history counts, and unarchiving gives it back as it was. */
export function describeDeckArchive(host: ConformanceHost): void {
  describe(`archived decks (${host.label})`, () => {
    let db: IDatabaseService;
    let scheduler: Scheduler;
    let deckId: string;
    let ids: string[];

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ filepath: "/test/archive.md" }));
      await syncNote(db, deckId, NOTE);
      scheduler = new Scheduler(db, DEFAULT_SETTINGS, { createBackup: async () => undefined });
      ids = (await db.getFlashcardsByDeck(deckId)).map((card) => card.id);
      // One card due two days ago, two new ones.
      await db.executeSql(
        "UPDATE flashcards SET state = 'review', stability = 30, interval = 1440, repetitions = 3, due_date = ? WHERE id = ?",
        [new Date(Date.now() - 2 * DAY).toISOString(), ids[0]]
      );
    });
    afterEach(async () => {
      await host.close(db);
    });

    async function customDeck(filter: boolean): Promise<CustomDeckGroup> {
      const definition: FilterDefinition = { version: 1, logic: "AND", rules: [] };
      const id = filter
        ? await db.createCustomDeck("Filter", "filter", JSON.stringify(definition))
        : await db.createCustomDeck("Picked");
      if (!filter) await db.addCardsToCustomDeck(id, ids);
      const deck = await db.getCustomDeckById(id);
      if (!deck) throw new Error("custom deck missing");
      return { ...deck, type: "custom", flashcardIds: ids };
    }

    it("marks the deck and unmarks it", async () => {
      expect((await db.getDeckById(deckId))?.archivedAt ?? null).toBeNull();
      await db.setDeckArchived(deckId, true);
      expect((await db.getAllDecksWithProfiles()).find((deck) => deck.id === deckId)?.archivedAt).toEqual(expect.any(String));
      await db.setDeckArchived(deckId, false);
      expect((await db.getDeckById(deckId))?.archivedAt ?? null).toBeNull();
    });

    it("offers nothing to review, in the deck or its counts, and still counts its cards", async () => {
      await db.setDeckArchived(deckId, true);
      expect(await scheduler.getNext(new Date(), deckId)).toBeNull();
      expect(await db.countNewCards(deckId)).toBe(0);
      expect(await db.countDueCards(deckId)).toBe(0);
      expect(await db.getReviewableFlashcards(deckId)).toEqual([]);
      expect((await db.getDeckCardStatsBatch()).find((row) => row.deckId === deckId)).toMatchObject({
        total: 3,
        newCount: 0,
        dueCount: 0,
        matureCount: 1,
      });
      expect((await loadDeckLateCounts(db, new Date(), 4)).get(deckId) ?? 0).toBe(0);
      const bounds = [new Date(Date.now() + DAY).toISOString()];
      expect((await loadDeckForecasts(db, bounds)).get(deckId)).toBeUndefined();
      const stats = new StatisticsService(db, DEFAULT_SETTINGS);
      expect((await stats.getDueForecast([deckId], 7)).late).toBe(0);
    });

    it.each([true, false])("leaves its cards out of custom deck reviews (filter: %s)", async (filter) => {
      const custom = await customDeck(filter);
      expect(await db.countDueCardsCustomDeck(custom.id)).toBe(1);
      await db.setDeckArchived(deckId, true);
      expect(await db.countDueCardsCustomDeck(custom.id)).toBe(0);
      expect(await db.countNewCardsCustomDeck(custom.id)).toBe(0);
      expect(await scheduler.getNextForCustomDeck(new Date(), custom)).toBeNull();
    });

    it("leaves its cards out of a cram run", async () => {
      const deck = await db.getDeckWithProfile(deckId);
      if (!deck) throw new Error("deck missing");
      await db.setDeckArchived(deckId, true);
      const cards = await db.getFlashcardsByDeck(deckId);
      const { sessionId } = await scheduler.startCramSession({ ...deck, type: "file" }, cards);
      expect(await scheduler.getNextCramCard(sessionId)).toBeNull();
    });

    it("keeps it out of its tag groups", async () => {
      const groups = new TagGroupService(db);
      expect((await groups.aggregateByTag(await db.getAllDecksWithProfiles())).length).toBeGreaterThan(0);
      await db.setDeckArchived(deckId, true);
      expect(await groups.aggregateByTag(await db.getAllDecksWithProfiles())).toEqual([]);
    });

    it("keeps its reviews in the statistics", async () => {
      const [card] = await db.getReviewCardsForReview(deckId);
      await scheduler.startFreshSession(deckId, new Date());
      await scheduler.rate(card, "good", 2000, new Date());
      const totals = async () => (await new StatisticsService(db, DEFAULT_SETTINGS).getReviewTotals([deckId])).totalReviews;
      const before = await totals();
      expect(before).toBe(1);
      await db.setDeckArchived(deckId, true);
      expect(await totals()).toBe(before);
    });

    it("gives every card back as it was, with suspended cards still suspended", async () => {
      await db.suspendCard(ids[1]);
      const before = await db.getFlashcardsByDeck(deckId);
      await db.setDeckArchived(deckId, true);
      await db.setDeckArchived(deckId, false);
      expect(await db.getFlashcardsByDeck(deckId)).toEqual(before);
      expect(await db.countNewCards(deckId)).toBe(1);
      expect((await scheduler.getNext(new Date(), deckId))?.id).toBe(ids[0]);
    });

    it("holds cards added to the note while it is archived", async () => {
      await db.setDeckArchived(deckId, true);
      await syncNote(db, deckId, `${NOTE}\n## Four\n\nFourth.\n`);
      expect(await db.countTotalCards(deckId)).toBe(4);
      expect(await db.countNewCards(deckId)).toBe(0);
      await db.setDeckArchived(deckId, false);
      expect(await db.countNewCards(deckId)).toBe(3);
    });

    it("counts the cards that fell due since it was archived", async () => {
      const archivedAt = new Date(Date.now() - 3 * DAY).toISOString();
      expect(await countDueSinceArchived(db, deckId, archivedAt)).toBe(1);
      expect(await countDueSinceArchived(db, deckId, new Date(Date.now() - DAY).toISOString())).toBe(0);
    });

    it("stays archived when its note is renamed, and frees the old name", async () => {
      await db.setDeckArchived(deckId, true);
      const at = (await db.getDeckById(deckId))?.archivedAt;
      await db.renameDeck(deckId, "deck_renamed", "Renamed", "/test/renamed.md");
      expect((await db.getDeckById("deck_renamed"))?.archivedAt).toBe(at);
      const again = await db.createDeck(testDeck({ filepath: "/test/archive.md" }));
      expect((await db.getDeckById(again))?.archivedAt ?? null).toBeNull();
    });

    it("follows another device's change, the newest one winning in any order", async () => {
      const at = (offset: number) => new Date(Date.parse("2099-01-01T00:00:00.000Z") + offset).toISOString();
      await applyOp(db, "remote-dev", archiveEntry(deckId, at(1), at(1)), quiet);
      expect((await db.getDeckById(deckId))?.archivedAt).toBe(at(1));
      await applyOp(db, "remote-dev", archiveEntry(deckId, null, at(3)), quiet);
      await applyOp(db, "remote-dev", archiveEntry(deckId, at(2), at(2)), quiet);
      expect((await db.getDeckById(deckId))?.archivedAt ?? null).toBeNull();
    });
  });
}
