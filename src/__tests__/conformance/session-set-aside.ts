import { Scheduler } from "../../services/Scheduler";
import { DEFAULT_SETTINGS } from "../../settings";
import { DEFAULT_DECK_PROFILE } from "../../database/types";
import type { DeckGroup, DeckProfile, Flashcard, IDatabaseService } from "../../index";
import { type ConformanceHost, syncNote, testDeck } from "./harness";

const FOUR = "## Q1\n\nA1\n\n## Q2\n\nA2\n\n## Q3\n\nA3\n\n## Q4\n\nA4\n";
const TWO = (prefix: string): string => `## ${prefix}1\n\nA1\n\n## ${prefix}2\n\nA2\n`;

/** Cards hidden during a session leave its goal only by what it would still have served; custom decks skip exam decks. */
export function describeSessionSetAside(host: ConformanceHost): void {
  describe(`session set-aside and custom decks (${host.label})`, () => {
    let db: IDatabaseService;
    let scheduler: Scheduler;

    async function profile(id: string, changes: Partial<DeckProfile>): Promise<DeckProfile> {
      await db.createProfile({ ...DEFAULT_DECK_PROFILE, id, name: id, isDefault: false, ...changes });
      const stored = await db.getProfileById(id);
      if (!stored) throw new Error("profile missing");
      return stored;
    }

    async function deckOn(filepath: string, content: string, profileId?: string): Promise<string> {
      const deckId = await db.createDeck(testDeck({ id: `deck_${filepath.replace(/\W/g, "")}`, filepath }));
      if (profileId) await db.updateDeck(deckId, { profileId });
      await syncNote(db, deckId, content);
      return deckId;
    }

    async function cardsOf(deckId: string): Promise<Flashcard[]> {
      return (await db.getFlashcardsByDeck(deckId)).sort((a, b) => a.front.localeCompare(b.front));
    }

    function groupOf(deckIds: string[], shared: DeckProfile): DeckGroup {
      return { type: "group", tag: "#pool", name: "pool", deckIds, profile: shared, lastReviewed: null, created: "", modified: "" };
    }

    beforeEach(async () => {
      db = await host.open();
      scheduler = new Scheduler(db, DEFAULT_SETTINGS, { createBackup: async () => undefined });
    });
    afterEach(async () => {
      await host.close(db);
    });

    it("leaves exam decks' cards out of manual and filtered custom decks", async () => {
      const exam = await profile("profile_exam_only", { examEnabled: true });
      const studied = await deckOn("/test/studied.md", "## Alpha #maths\n\nA\n");
      const tested = await deckOn("/test/tested.md", "## Beta #maths\n\nB\n", exam.id);
      const [alpha] = await cardsOf(studied);
      const [beta] = await cardsOf(tested);

      const picked = await db.createCustomDeck("Picked");
      await db.addCardsToCustomDeck(picked, [alpha.id, beta.id]);
      expect(await db.countNewCardsCustomDeck(picked)).toBe(1);
      expect((await db.getNewCardsForCustomDeck(picked)).map((card) => card.id)).toEqual([alpha.id]);

      const rules = { version: 1, logic: "AND", rules: [{ field: "tags", operator: "contains", value: "maths" }] };
      const filtered = await db.createCustomDeck("Maths", "filter", JSON.stringify(rules));
      expect(await db.countNewCardsCustomDeck(filtered)).toBe(1);
      expect((await db.getNewCardsForCustomDeck(filtered)).map((card) => card.id)).toEqual([alpha.id]);
    });

    it("keeps the goal when another new card takes a buried card's place, and lowers it when none can", async () => {
      const limited = await profile("profile_two_new", { hasNewCardsLimitEnabled: true, newCardsPerDay: 2 });
      const deckId = await deckOn("/test/limited.md", FOUR, limited.id);
      const now = new Date();
      const { sessionId } = await scheduler.startFreshSession(deckId, now);
      const [q1, q2] = await cardsOf(deckId);
      expect((await scheduler.getSessionProgress(sessionId))?.goalTotal).toBe(2);

      await scheduler.buryCard(q1.id, scheduler.getBuryUntilForNextDay(now));
      expect((await scheduler.getSessionProgress(sessionId))?.goalTotal).toBe(2);

      await db.updateProfile(limited.id, { hasNewCardsLimitEnabled: false });
      const fresh = await scheduler.startFreshSession(deckId, now);
      expect((await scheduler.getSessionProgress(fresh.sessionId))?.goalTotal).toBe(3);
      await scheduler.suspendCard(q2.id);
      expect((await scheduler.getSessionProgress(fresh.sessionId))?.goalTotal).toBe(2);
    });

    it("counts a group's shared allowance, not each deck's, when a card is set aside", async () => {
      const shared = await profile("profile_pool", { hasNewCardsLimitEnabled: true, newCardsPerDay: 2, groupDailyLimits: true });
      const a = await deckOn("/test/pool-a.md", TWO("A"), shared.id);
      const b = await deckOn("/test/pool-b.md", TWO("B"), shared.id);
      const now = new Date();
      const group = groupOf([a, b], shared);
      const { sessionId } = await scheduler.startReviewSessionForDeckGroup(group, now);
      scheduler.setCurrentSession(sessionId);
      expect((await scheduler.getSessionProgress(sessionId))?.goalTotal).toBe(2);

      const [a1] = await cardsOf(a);
      await scheduler.buryCard(a1.id, scheduler.getBuryUntilForNextDay(now));
      expect((await scheduler.getSessionProgress(sessionId))?.goalTotal).toBe(2);
    });

    it("counts each deck's own allowance when the group's profile does not share one", async () => {
      const each = await profile("profile_each", { hasNewCardsLimitEnabled: true, newCardsPerDay: 2, groupDailyLimits: false });
      const a = await deckOn("/test/each-a.md", TWO("A"), each.id);
      const b = await deckOn("/test/each-b.md", TWO("B"), each.id);
      const now = new Date();
      const { sessionId } = await scheduler.startReviewSessionForDeckGroup(groupOf([a, b], each), now);
      scheduler.setCurrentSession(sessionId);
      expect((await scheduler.getSessionProgress(sessionId))?.goalTotal).toBe(4);

      const [a1] = await cardsOf(a);
      await scheduler.buryCard(a1.id, scheduler.getBuryUntilForNextDay(now));
      expect((await scheduler.getSessionProgress(sessionId))?.goalTotal).toBe(3);
    });
  });
}
