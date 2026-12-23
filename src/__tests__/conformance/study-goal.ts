import { dateAfter, planGoal, weekdayOf } from "../../services/goal-planner";
import { goalCover, loadGoalScopes } from "../../services/goal-cover";
import { GoalRecall, goalsToday, loadGoalEntries } from "../../services/goal-progress";
import { Scheduler } from "../../services/Scheduler";
import { StatisticsService } from "../../services/StatisticsService";
import { EVERY_WEEKDAY, loadStudyGoals, moveStudyGoal, writeStudyGoal, type GoalTerms } from "../../services/study-goal";
import { applyOp } from "../../services/SyncLog.handlers";
import { DEFAULT_SETTINGS } from "../../settings";
import type { IDatabaseService, ILogger, SyncLogEntry } from "../../index";
import { DEFAULT_DECK_PROFILE } from "../../database/types";
import { studyDayKey } from "../../utils/date-utils";
import { findScope } from "../../utils/stats-scope";
import { type ConformanceHost, syncNote, testDeck } from "./harness";

const quiet: ILogger = { debug: () => {}, error: () => {} };
const DAY = 86_400_000;
const NOW = new Date();
const TODAY = studyDayKey(NOW, DEFAULT_SETTINGS.review.nextDayStartsAt);
const note = (count: number, name = "Card"): string =>
  Array.from({ length: count }, (_, i) => `## ${name} ${i}\n\nBack ${i}.\n`).join("\n");

const terms = (days: number, more: Partial<GoalTerms> = {}): GoalTerms => ({
  targetDate: dateAfter(TODAY, days),
  studyDays: EVERY_WEEKDAY,
  minutes: null,
  cards: null,
  ...more,
});

function goalEntry(scope: string, targetDate: string | null, at: string): SyncLogEntry {
  return {
    hlc: [Date.parse(at), 0, "remote-dev"],
    s: 1,
    v: 1,
    o: "study_goal",
    p: { scope, targetDate, studyDays: "135", minutes: 10, cards: null, at },
  };
}

/** A goal keeps what the learner chose, follows other devices, and reads its progress from the cards. */
export function describeStudyGoals(host: ConformanceHost): void {
  describe(`study goals (${host.label})`, () => {
    let db: IDatabaseService;
    let deckId: string;
    let scope: string;

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ name: "Analysis", filepath: "Maths/Analysis.md" }));
      scope = `deck:${deckId}`;
      await syncNote(db, deckId, note(20));
    });
    afterEach(async () => {
      await host.close(db);
    });

    /** Rates the deck's next `count` new cards, `daysAgo` days before now. */
    async function learn(count: number, daysAgo = 0): Promise<void> {
      const scheduler = new Scheduler(db, DEFAULT_SETTINGS, { createBackup: async () => undefined });
      await scheduler.startFreshSession(deckId, new Date());
      const cards = (await db.getFlashcardsByDeck(deckId)).filter((card) => card.state === "new" && !card.suspendedAt);
      for (const card of cards.slice(0, count)) {
        await scheduler.rate(card.id, "easy", 4000);
        if (daysAgo === 0) continue;
        const at = new Date(Date.now() - daysAgo * DAY).toISOString();
        await db.executeSql("UPDATE review_logs SET reviewed_at = ? WHERE flashcard_id = ?", [at, card.id]);
      }
    }

    it("stores a goal, changes it and removes it", async () => {
      await writeStudyGoal(db, scope, terms(50, { studyDays: [5, 1], minutes: 15, cards: 12 }), "2026-12-22T10:00:00.000Z");
      expect(await loadStudyGoals(db)).toEqual([
        { scope, targetDate: dateAfter(TODAY, 50), studyDays: [1, 5], minutes: 15, cards: 12, modified: "2026-12-22T10:00:00.000Z" },
      ]);
      // Two changes in one millisecond: the second one holds.
      await writeStudyGoal(db, scope, terms(60), "2026-12-22T10:00:00.000Z");
      expect((await loadStudyGoals(db))[0]).toMatchObject({ targetDate: dateAfter(TODAY, 60), minutes: null, cards: null });
      await writeStudyGoal(db, scope, null, "2026-12-22T10:00:00.000Z");
      expect(await loadStudyGoals(db)).toEqual([]);
    });

    it("follows another device's change, the newest one winning in any order", async () => {
      const at = (offset: number) => new Date(Date.parse("2099-01-01T00:00:00.000Z") + offset).toISOString();
      await applyOp(db, "remote-dev", goalEntry(scope, "2099-03-01", at(1)), quiet);
      expect(await loadStudyGoals(db)).toMatchObject([{ targetDate: "2099-03-01", studyDays: [1, 3, 5], minutes: 10 }]);
      await applyOp(db, "remote-dev", goalEntry(scope, null, at(3)), quiet);
      await applyOp(db, "remote-dev", goalEntry(scope, "2099-04-01", at(2)), quiet);
      expect(await loadStudyGoals(db)).toEqual([]);
    });

    it("moves with a renamed deck and frees the old scope", async () => {
      await writeStudyGoal(db, scope, terms(50), NOW.toISOString());
      expect(await moveStudyGoal(db, scope, "deck:other", NOW.toISOString())).toHaveLength(2);
      expect((await loadStudyGoals(db)).map((goal) => goal.scope)).toEqual(["deck:other"]);
      expect(await moveStudyGoal(db, "deck:none", "deck:x", NOW.toISOString())).toEqual([]);
    });

    it("moves with a renamed folder, the folders inside it included", async () => {
      for (const folder of ["Maths", "Maths/Analysis", "Maths 2"]) {
        await writeStudyGoal(db, `folder:${folder}`, terms(50), NOW.toISOString());
      }
      expect(await moveStudyGoal(db, "folder:Maths", "folder:Uni/Maths", NOW.toISOString())).toHaveLength(4);
      const scopes = (await loadStudyGoals(db)).map((goal) => goal.scope).sort();
      expect(scopes).toEqual(["folder:Maths 2", "folder:Uni/Maths", "folder:Uni/Maths/Analysis"]);
    });

    it("gives today's part of a deck's goal and of its folder's", async () => {
      const second = await db.createDeck(testDeck({ id: "deck_second", filepath: "Maths/Algebra.md" }));
      await syncNote(db, second, note(30, "Rule"));
      await writeStudyGoal(db, scope, terms(10), NOW.toISOString());
      await writeStudyGoal(db, "folder:Maths", terms(5), NOW.toISOString());
      const entries = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW);
      expect(entries.map((entry) => [entry.name, entry.deckIds.length, entry.total, entry.newPerDay, entry.newLeft])).toEqual([
        ["Maths", 2, 50, 10, 10],
        ["Analysis", 1, 20, 3, 3],
      ]);
      await learn(2);
      const after = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW);
      expect(after.map((entry) => [entry.seen, entry.newPerDay, entry.newLeft, entry.studiedToday])).toEqual([
        [2, 10, 8, true],
        [2, 3, 1, true],
      ]);
      // Learned as easy, so neither card comes back today.
      expect(after.map((entry) => [entry.done, entry.today])).toEqual([
        [2, 10],
        [2, 3],
      ]);
      expect(goalsToday(after)).toMatchObject({ done: 2, today: 10 });
    });

    it("leaves out exam, archived and removed decks", async () => {
      await writeStudyGoal(db, scope, terms(10), NOW.toISOString());
      await writeStudyGoal(db, "deck:gone", terms(10), NOW.toISOString());
      expect(await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW)).toHaveLength(1);
      await db.setDeckArchived(deckId, true);
      expect(await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW)).toEqual([]);
    });

    it("counts a card that is due again as left, not done", async () => {
      await writeStudyGoal(db, scope, terms(10), NOW.toISOString());
      await learn(2);
      const [card] = (await db.getFlashcardsByDeck(deckId)).filter((each) => each.state !== "new");
      await db.executeSql("UPDATE flashcards SET due_date = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), card.id]);
      const [entry] = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map());
      // Three new cards a day, two of them learned.
      expect(entry).toMatchObject({ done: 1, due: 1, newLeft: 1, today: 3 });
    });

    it("offers folders, tags and decks for a goal, exam and custom decks left out", async () => {
      const exam = await db.createDeck(testDeck({ id: "deck_exam", name: "Exam", filepath: "Maths/Exam.md" }));
      await syncNote(db, exam, note(5, "Question"));
      const profileId = await db.createProfile({ ...DEFAULT_DECK_PROFILE, id: "exam-profile", name: "Exam", isDefault: false, examEnabled: true });
      await db.updateDeck(exam, { profileId });
      const scopes = await loadGoalScopes(db, DEFAULT_SETTINGS);
      expect(goalCover(scopes, "folder:Maths")).toEqual({
        scope: "folder:Maths",
        name: "Maths",
        kind: "folder",
        course: null,
        deckIds: [deckId],
        decks: ["Analysis"],
      });
      expect(findScope(scopes, "folder:Maths")?.cards).toBe(20);
      expect(goalCover(scopes, `deck:${exam}`)).toBeNull();
      expect(goalCover(scopes, "section:files")).toBeNull();
    });

    it("works out what a goal keeps if nothing more is studied, again only when its cards change", async () => {
      await writeStudyGoal(db, scope, terms(40), NOW.toISOString());
      await learn(10);
      const recall = new GoalRecall();
      const entries = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW);
      expect(recall.fill(entries)[0].kept).toBeNull();
      expect(await recall.refresh(db, DEFAULT_SETTINGS, entries, { now: NOW })).toBe(true);
      const { kept } = recall.fill(entries)[0];
      // Half the cards are seen, and some of those are forgotten in 40 days.
      expect(kept).toBeGreaterThan(0.1);
      expect(kept).toBeLessThan(0.5);
      expect(await recall.refresh(db, DEFAULT_SETTINGS, entries, { now: NOW })).toBe(false);
      await learn(5);
      const more = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW);
      expect(await recall.refresh(db, DEFAULT_SETTINGS, more, { now: NOW, current: () => false })).toBe(false);
      expect(await recall.refresh(db, DEFAULT_SETTINGS, more, { now: NOW })).toBe(true);
      expect(recall.fill(more)[0].kept).toBeGreaterThan(kept ?? 1);
    });

    it("counts the study days without a review since the last one", async () => {
      await writeStudyGoal(db, scope, terms(20), new Date(Date.now() - 5 * DAY).toISOString());
      await learn(1, 3);
      const [entry] = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW);
      expect(entry).toMatchObject({ missed: 2, status: "missed" });
    });

    it("prepares a deck's cards for planning, suspended ones left out", async () => {
      const [first] = await db.getFlashcardsByDeck(deckId);
      await db.suspendCard(first.id);
      await learn(4);
      const stats = new StatisticsService(db, DEFAULT_SETTINGS);
      const study = await stats.getGoalStudy([deckId], NOW);
      if (!study) throw new Error("nothing to plan");
      expect(study).toMatchObject({ today: TODAY, total: 19, seen: 4, learnedToday: 4, studiedToday: true });
      expect(study.decks.map((deck) => [deck.unseen, deck.deck.cards.length])).toEqual([[15, 4]]);
      expect(planGoal(study, terms(10), undefined, 1)).toMatchObject({ cards: 19, seen: 19, newPerDay: 3 });
      expect(await stats.getGoalStudy([], NOW)).toBeNull();
    });

    it("reads the usual study days from the last four weeks", async () => {
      const stats = new StatisticsService(db, DEFAULT_SETTINGS);
      expect(await stats.getStudyWeekdays(NOW)).toEqual([]);
      // One weekday twice, another once.
      for (const ago of [8, 15, 12]) await learn(1, ago);
      expect(await stats.getStudyWeekdays(NOW)).toEqual([weekdayOf(dateAfter(TODAY, -8))]);
    });
  });
}
