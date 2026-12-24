import { loadReminderParts, loadReminderScopes, type ReminderScope } from "../../services/deck-reminders";
import { dateAfter } from "../../services/goal-planner";
import { Scheduler } from "../../services/Scheduler";
import { DEFAULT_GOAL_FILL, DEFAULT_LEVEL_SHARE, EVERY_WEEKDAY, writeStudyGoal, type GoalTerms } from "../../services/study-goal";
import { DEFAULT_SETTINGS } from "../../settings";
import type { DecksSettings, IDatabaseService } from "../../index";
import { studyDayKey, studyDayStartAfter } from "../../utils/date-utils";
import { type ConformanceHost, syncNote, testDeck } from "./harness";

const DAY = 86_400_000;
const NOW = new Date();
const ROLLOVER = DEFAULT_SETTINGS.review.nextDayStartsAt;
const TODAY = studyDayKey(NOW, ROLLOVER);
/** Inside the study day `days` after today, whatever hour the suite runs at. */
const onDay = (days: number): Date => new Date(studyDayStartAfter(NOW, ROLLOVER, days).getTime() + 6 * 3_600_000);
const note = (count: number, name = "Card"): string =>
  Array.from({ length: count }, (_, i) => `## ${name} ${i}\n\nBack ${i}.\n`).join("\n");
const goal = (days: number): GoalTerms => ({
  targetDate: dateAfter(TODAY, days),
  studyDays: EVERY_WEEKDAY,
  minutes: null,
  cards: null,
  level: null,
  levelShare: DEFAULT_LEVEL_SHARE,
  fill: DEFAULT_GOAL_FILL,
});

/** Reminders ask for what a goal or the recent pace leaves for a day, never more than the deck offers. */
export function describeDeckReminders(host: ConformanceHost): void {
  describe(`deck reminders (${host.label})`, () => {
    let db: IDatabaseService;
    let deckId: string;
    let scope: string;

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ name: "Analysis", filepath: "Maths/Analysis.md" }));
      scope = `deck:${deckId}`;
      await syncNote(db, deckId, note(40));
    });
    afterEach(async () => {
      await host.close(db);
    });

    /** Rates the deck's next `count` new cards `daysAgo` days before now, due `dueIn` days from now. */
    async function learn(count: number, daysAgo = 0, dueIn = 30): Promise<void> {
      const scheduler = new Scheduler(db, DEFAULT_SETTINGS, { createBackup: async () => undefined });
      await scheduler.startFreshSession(deckId, new Date());
      const cards = (await db.getFlashcardsByDeck(deckId)).filter((card) => card.state === "new");
      for (const card of cards.slice(0, count)) {
        await scheduler.rate(card.id, "good", 6000);
        await db.executeSql("UPDATE flashcards SET due_date = ? WHERE id = ?", [new Date(NOW.getTime() + dueIn * DAY).toISOString(), card.id]);
        if (daysAgo === 0) continue;
        const at = new Date(Date.now() - daysAgo * DAY).toISOString();
        await db.executeSql("UPDATE review_logs SET reviewed_at = ? WHERE flashcard_id = ?", [at, card.id]);
      }
    }

    async function load(since = NOW, settings: DecksSettings = DEFAULT_SETTINGS): Promise<ReminderScope> {
      const [found] = await loadReminderScopes(db, settings, [{ scope, since: since.toISOString() }], { now: NOW });
      if (!found) throw new Error("no such scope");
      return found;
    }

    it("shares a goal's part of today and of the days after", async () => {
      await writeStudyGoal(db, scope, goal(10), NOW.toISOString());
      const found = await load();
      expect(found).toMatchObject({ name: "Analysis", deckIds: [deckId], doneToday: 0, started: false, lastStudied: null });
      const [parts] = await loadReminderParts(db, DEFAULT_SETTINGS, [found], [NOW, onDay(1)], NOW);
      expect(found.goal?.newLeft).toBeGreaterThan(0);
      expect(parts[0]).toEqual({ reviews: 0, newCards: found.goal?.newLeft });
      // Nothing studied today leaves the same cards for one day less.
      expect(parts[1].newCards).toBeGreaterThanOrEqual(parts[0].newCards);
    });

    it("answers in the order it was asked, whatever the order of the instants", async () => {
      await learn(6, 3, 1);
      const found = await load();
      const at = [onDay(3), NOW];
      const [[later, now]] = await loadReminderParts(db, DEFAULT_SETTINGS, [found], at, NOW);
      expect(later.reviews).toBe(6);
      expect(now.reviews).toBe(0);
    });

    it("spreads late cards over the goal's days, as the goal itself does", async () => {
      await learn(28, 9, -4);
      await writeStudyGoal(db, scope, goal(30), NOW.toISOString());
      const found = await load();
      const [[today, tomorrow]] = await loadReminderParts(db, DEFAULT_SETTINGS, [found], [NOW, onDay(1)], NOW);
      expect(found.goal).toMatchObject({ late: 2, due: 0, open: { late: 28 } });
      expect(today.reviews).toBe(2);
      // Nothing reviewed today leaves all of them for one day less.
      expect(tomorrow.reviews).toBe(3);
    });

    it("goes by a goal being set in place of the stored one", async () => {
      const draft = { ...goal(4), scope, modified: NOW.toISOString() };
      const [found] = await loadReminderScopes(db, DEFAULT_SETTINGS, [{ scope, since: NOW.toISOString() }], { goals: [draft], now: NOW });
      expect(found.goal?.goal.targetDate).toBe(draft.targetDate);
      expect(found.goalDays).toEqual(EVERY_WEEKDAY);
      expect(await load()).toMatchObject({ goal: null, goalDays: null });
    });

    it("keeps a passed goal's study days but plans without it", async () => {
      await writeStudyGoal(db, scope, { ...goal(-2), studyDays: [1, 3] }, NOW.toISOString());
      expect(await load()).toMatchObject({ goal: null, goalDays: [1, 3] });
    });

    it("counts a card's repeats of a day into the time it takes", async () => {
      expect((await load()).secondsPerNewCard).toBe(12);
      await learn(3);
      expect((await load()).secondsPerNewCard).toBeCloseTo(6);
      const [card] = (await db.getFlashcardsByDeck(deckId)).filter((one) => one.state !== "new");
      const scheduler = new Scheduler(db, DEFAULT_SETTINGS, { createBackup: async () => undefined });
      for (let i = 0; i < 3; i++) await scheduler.rate(card.id, "again", 6000);
      // Six answers of 6 seconds for three cards.
      expect((await load()).secondsPerNewCard).toBeCloseTo(12);
    });

    it("without a goal offers due cards and new ones at the recent pace", async () => {
      // 15 three days ago and none since are 5 a day.
      await learn(15, 3, -1);
      const found = await load(new Date(NOW.getTime() - 10 * DAY));
      expect(found).toMatchObject({ started: true, lastStudied: studyDayKey(new Date(NOW.getTime() - 3 * DAY), ROLLOVER) });
      expect(found.secondsPerNewCard).toBeCloseTo(6);
      const [[today]] = await loadReminderParts(db, DEFAULT_SETTINGS, [found], [NOW], NOW);
      expect(today).toEqual({ reviews: 15, newCards: 5 });
    });

    it("keeps a deck's first day whole, and goes on at what was learned on it", async () => {
      await learn(5);
      const first = await load();
      expect(first).toMatchObject({ started: false, learnedToday: 5 });
      const [[today, tomorrow]] = await loadReminderParts(db, DEFAULT_SETTINGS, [first], [NOW, onDay(1)], NOW);
      expect(today.newCards).toBe(5);
      expect(tomorrow.newCards).toBe(10);
      await learn(9);
      const [parts] = await loadReminderParts(db, DEFAULT_SETTINGS, [await load()], [NOW, onDay(1)], NOW);
      expect(parts.map((part) => part.newCards)).toEqual([0, 14]);
    });

    it("holds the pace while today's cards are being learned", async () => {
      await learn(8, 1);
      const before = await loadReminderParts(db, DEFAULT_SETTINGS, [await load()], [NOW], NOW);
      expect(before[0][0].newCards).toBe(8);
      await learn(3);
      const after = await loadReminderParts(db, DEFAULT_SETTINGS, [await load()], [NOW], NOW);
      expect(after[0][0].newCards).toBe(5);
    });

    it("brings no new cards for a deck that took on none for a month", async () => {
      await learn(6, 40, -1);
      const [[today]] = await loadReminderParts(db, DEFAULT_SETTINGS, [await load()], [NOW], NOW);
      expect(today).toEqual({ reviews: 6, newCards: 0 });
    });

    it("starts a deck nobody studied yet with a few new cards", async () => {
      const [[today]] = await loadReminderParts(db, DEFAULT_SETTINGS, [await load()], [NOW], NOW);
      expect(today).toEqual({ reviews: 0, newCards: 10 });
    });

    it("leaves less once some of today is done", async () => {
      await writeStudyGoal(db, scope, goal(10), NOW.toISOString());
      const before = await load();
      await learn(2);
      const after = await load();
      expect(after).toMatchObject({ doneToday: 2, learnedToday: 2, lastStudied: TODAY });
      const [[today]] = await loadReminderParts(db, DEFAULT_SETTINGS, [after], [NOW], NOW);
      expect(today.newCards).toBe((before.goal?.newLeft ?? 0) - 2);
    });

    it("keeps to the daily limits without a goal", async () => {
      await learn(8, 3, -1);
      const settings: DecksSettings = {
        ...DEFAULT_SETTINGS,
        review: { ...DEFAULT_SETTINGS.review, hasGlobalReviewCap: true, globalReviewCapAmount: 5 },
      };
      const [[today]] = await loadReminderParts(db, settings, [await load(NOW, settings)], [NOW], NOW);
      expect(today).toEqual({ reviews: 5, newCards: 0 });
    });

    it("leaves out decks that are gone, archived or exams", async () => {
      const wanted = [
        { scope, since: NOW.toISOString() },
        { scope: "deck:gone", since: NOW.toISOString() },
      ];
      expect(await loadReminderScopes(db, DEFAULT_SETTINGS, wanted, { now: NOW })).toHaveLength(1);
      await db.setDeckArchived(deckId, true);
      expect(await loadReminderScopes(db, DEFAULT_SETTINGS, wanted, { now: NOW })).toEqual([]);
    });
  });
}
