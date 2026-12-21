import { Scheduler } from "../../services/Scheduler";
import { applyOp } from "../../services/SyncLog.handlers";
import { isReverseCardId } from "../../services/ReverseCards";
import { DEFAULT_SETTINGS } from "../../settings";
import type {
  DeckProfile,
  Flashcard,
  IDatabaseService,
  ILogger,
  ISyncLog,
  ProfileUpsertOp,
  SyncLogEntry,
  SyncOpV1,
} from "../../index";
import { type ConformanceHost, testDeck } from "./harness";

const LINES = "## Body\n\nThe ==heart== pumps ==blood==.\nThe ==lungs== take in ==air==.\n";
const TWO_NOTES = "## Body\n\nThe ==heart== pumps ==blood==.\n\n## Sky\n\nThe ==sun== is a ==star==.\n";
const REVERSE = "---\nreverse: true\n---\n## küssen\n\nto kiss\n\n## passen\n\nto fit\n";
const quiet: ILogger = { debug: () => {}, error: () => {} };

function upsertEntry(profile: DeckProfile, changes: Partial<ProfileUpsertOp["p"]>): SyncLogEntry {
  const p: ProfileUpsertOp["p"] = {
    id: profile.id,
    name: profile.name,
    hasNewCardsLimitEnabled: profile.hasNewCardsLimitEnabled,
    newCardsPerDay: profile.newCardsPerDay,
    hasReviewCardsLimitEnabled: profile.hasReviewCardsLimitEnabled,
    reviewCardsPerDay: profile.reviewCardsPerDay,
    headerLevel: profile.headerLevel,
    reviewOrder: profile.reviewOrder,
    learningSteps: profile.learningSteps,
    relearningSteps: profile.relearningSteps,
    fsrsRequestRetention: profile.fsrs.requestRetention,
    fsrsProfile: profile.fsrs.profile,
    clozeEnabled: profile.clozeEnabled,
    clozeShowContext: profile.clozeShowContext,
    isDefault: profile.isDefault,
    created: profile.created,
    modified: "2099-01-01T00:00:00.000Z",
    ...changes,
  };
  const op: ProfileUpsertOp = { o: "profile_upsert", p };
  return { hlc: [Date.parse(p.modified), 0, "remote-dev"], s: 1, v: 1, ...op };
}

/** Answering a card buries its note's other cards due today until the next study day. */
export function describeBuryRelated(host: ConformanceHost): void {
  describe(`bury related cards (${host.label})`, () => {
    let db: IDatabaseService;
    let scheduler: Scheduler;
    let deckId: string;
    let profileId: string;
    let syncOps: SyncOpV1[];

    async function cards(): Promise<Flashcard[]> {
      const all = await db.getFlashcardsByDeck(deckId);
      return all.sort((a, b) => (a.clozeOrder ?? 0) - (b.clozeOrder ?? 0));
    }

    async function buried(): Promise<string[]> {
      return (await cards()).filter((card) => card.buriedUntil !== null).map((card) => card.id);
    }

    async function syncNote(content: string, reverseCards = false): Promise<void> {
      const deck = await db.getDeckWithProfile(deckId);
      if (!deck) throw new Error("deck missing");
      await db.syncFlashcardsForDeck({
        deckId,
        deckName: deck.name,
        deckFilepath: deck.filepath,
        deckConfig: deck.profile,
        fileContent: content,
        clozeEnabled: true,
        reverseCards,
      });
    }

    async function setProfile(changes: Partial<DeckProfile>): Promise<void> {
      await db.updateProfile(profileId, changes);
    }

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ filepath: "/test/bury-related.md" }));
      const deck = await db.getDeckWithProfile(deckId);
      if (!deck) throw new Error("deck missing");
      profileId = deck.profile.id;
      await setProfile({ clozeEnabled: true, buryRelatedCards: true });
      scheduler = new Scheduler(db, DEFAULT_SETTINGS, { createBackup: async () => undefined });
      syncOps = [];
      const syncLog: ISyncLog = { append: (op) => syncOps.push(op) };
      scheduler.setSyncLog(syncLog);
    });
    afterEach(async () => {
      await host.close(db);
    });

    it("keeps the setting on the profile and in its sync op", async () => {
      const stored = await db.getProfileById(profileId);
      expect(stored?.buryRelatedCards).toBe(true);
      if (!stored) return;

      // An op from a client that predates the field keeps the stored value.
      await applyOp(db, "remote-dev", upsertEntry(stored, {}), quiet);
      expect((await db.getProfileById(profileId))?.buryRelatedCards).toBe(true);

      const later = { buryRelatedCards: false, modified: "2099-01-02T00:00:00.000Z" };
      await applyOp(db, "remote-dev", upsertEntry(stored, later), quiet);
      expect((await db.getProfileById(profileId))?.buryRelatedCards).toBe(false);
    });

    it("buries a note's other clozes until the next study day and asks one step", async () => {
      await syncNote(LINES);
      const now = new Date();
      const { sessionId } = await scheduler.startFreshSession(deckId, now);
      const [heart, blood, lungs, air] = await cards();
      expect((await scheduler.getClozeSteps(heart, now)).map((step) => step.cards.map((card) => card.id))).toEqual([
        [heart.id],
      ]);

      await scheduler.rate(heart, "good", 2000, now);

      expect((await buried()).sort()).toEqual([blood.id, lungs.id, air.id].sort());
      const until = scheduler.getBuryUntilForNextDay(now);
      for (const card of await cards()) if (card.id !== heart.id) expect(card.buriedUntil).toBe(until);
      expect(await scheduler.getNext(new Date(), deckId)).toBeNull();
      const progress = await scheduler.getSessionProgress(sessionId);
      expect(progress).toMatchObject({ doneUnique: 1, goalTotal: 1 });
    });

    it("rates a line together and buries only the clozes on other lines", async () => {
      await setProfile({ clozeGroupByLine: true });
      await syncNote(LINES);
      const now = new Date();
      await scheduler.startFreshSession(deckId, now);
      const [heart, blood, lungs, air] = await cards();
      const [first] = await scheduler.getClozeSteps(heart, now);
      expect(first.cards.map((card) => card.id)).toEqual([heart.id, blood.id]);

      await scheduler.rateGroup(first.cards, "good", 2000, now);

      expect((await buried()).sort()).toEqual([lungs.id, air.id].sort());
    });

    it("brings the buried cards back, and their place in the session, when the rating is undone", async () => {
      await syncNote(LINES);
      const now = new Date();
      const { sessionId } = await scheduler.startFreshSession(deckId, now);
      const [heart] = await cards();
      await scheduler.rate(heart, "good", 2000, now);

      await scheduler.undoLastReview();

      expect(await buried()).toEqual([]);
      expect(await scheduler.getSessionProgress(sessionId)).toMatchObject({ doneUnique: 0, goalTotal: 4 });
    });

    it("keeps the session's goal where other new cards take the buried ones' places", async () => {
      await setProfile({ hasNewCardsLimitEnabled: true, newCardsPerDay: 2 });
      await syncNote(TWO_NOTES);
      const now = new Date();
      const { sessionId } = await scheduler.startFreshSession(deckId, now);
      const [heart, blood] = (await cards()).filter((card) => `${card.front} ${card.back}`.includes("heart"));
      await scheduler.rate(heart, "good", 2000, now);

      expect(await buried()).toEqual([blood.id]);
      expect(await scheduler.getSessionProgress(sessionId)).toMatchObject({ doneUnique: 1, goalTotal: 2 });
      const next = await scheduler.getNext(new Date(), deckId);
      expect(`${next?.front} ${next?.back}`).toContain("sun");
    });

    it("buries a card's reverse, and a reverse card's note card", async () => {
      await syncNote(REVERSE, true);
      const now = new Date();
      await scheduler.startFreshSession(deckId, now);
      const all = await cards();
      const kiss = all.find((card) => card.front === "küssen" && !isReverseCardId(card.id));
      const kissBack = all.find((card) => card.back === "küssen" && isReverseCardId(card.id));
      const fitBack = all.find((card) => card.back === "passen" && isReverseCardId(card.id));
      const fit = all.find((card) => card.front === "passen" && !isReverseCardId(card.id));
      if (!kiss || !kissBack || !fitBack || !fit) throw new Error("cards missing");

      await scheduler.rate(kiss, "good", 2000, now);
      expect(await buried()).toEqual([kissBack.id]);

      await scheduler.rate(fitBack, "good", 2000, now);
      expect((await buried()).sort()).toEqual([kissBack.id, fit.id].sort());
    });

    it("buries nothing when the profile's setting is off", async () => {
      await setProfile({ buryRelatedCards: false });
      await syncNote(LINES);
      const now = new Date();
      await scheduler.startFreshSession(deckId, now);
      const [heart] = await cards();
      expect(await scheduler.getClozeSteps(heart, now)).toHaveLength(4);
      await scheduler.rate(heart, "good", 2000, now);
      expect(await buried()).toEqual([]);
    });
  });
}
