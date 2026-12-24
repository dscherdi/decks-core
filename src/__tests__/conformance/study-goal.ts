import { dateAfter, planGoal, weekdayOf } from "../../services/goal-planner";
import { goalCover, loadGoalScopes } from "../../services/goal-cover";
import { GoalRecall, goalSession, goalsToday, loadGoalEntries } from "../../services/goal-progress";
import { Scheduler } from "../../services/Scheduler";
import { StatisticsService } from "../../services/StatisticsService";
import { DEFAULT_GOAL_FILL, DEFAULT_LEVEL_SHARE, EVERY_WEEKDAY, LEVEL_SHARES, loadStudyGoals, moveStudyGoal, writeStudyGoal, type GoalFill, type GoalTerms } from "../../services/study-goal";
import { applyOp } from "../../services/SyncLog.handlers";
import { DEFAULT_SETTINGS } from "../../settings";
import type { IDatabaseService, ILogger, SyncLogEntry } from "../../index";
import { DEFAULT_DECK_PROFILE } from "../../database/types";
import { studyDayKey, studyDayStart } from "../../utils/date-utils";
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
  level: null,
  levelShare: DEFAULT_LEVEL_SHARE,
  fill: DEFAULT_GOAL_FILL,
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
        {
          scope,
          targetDate: dateAfter(TODAY, 50),
          studyDays: [1, 5],
          minutes: 15,
          cards: 12,
          level: null,
          levelShare: 0.9,
          fill: DEFAULT_GOAL_FILL,
          modified: "2026-12-22T10:00:00.000Z",
        },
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

    it("keeps a goal's level and how it fills the days", async () => {
      const fill: GoalFill = { newCards: 12, dueCards: 80, lateDays: null, order: ["due", "new", "late"], together: false, newOrder: "random" };
      await writeStudyGoal(db, scope, terms(50, { level: "mastered", fill }), "2026-12-22T10:00:00.000Z");
      expect((await loadStudyGoals(db))[0]).toMatchObject({ level: "mastered", fill });
      // A device from before levels says nothing about the fill, and has no levels.
      await applyOp(db, "remote-dev", goalEntry(scope, "2099-03-01", "2099-01-01T00:00:00.000Z"), quiet);
      expect((await loadStudyGoals(db))[0]).toMatchObject({ targetDate: "2099-03-01", level: null, fill });
    });

    it("keeps the share of the cards a level is for, and starts from the usual one", async () => {
      const shareOf = async () => (await loadStudyGoals(db))[0].levelShare;
      for (const levelShare of LEVEL_SHARES) {
        await writeStudyGoal(db, scope, terms(50, { level: "mastered", levelShare }), "2026-12-22T10:00:00.000Z");
        expect(await shareOf()).toBe(levelShare);
      }
      for (const fill of ['{"share":37}', '{"share":"80"}', '{"new":5}', "{", ""]) {
        await db.executeSql("UPDATE study_goals SET fill = ? WHERE scope = ?", [fill, scope]);
        expect(await shareOf()).toBe(DEFAULT_LEVEL_SHARE);
      }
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
      expect(entry).toMatchObject({ missed: 2, status: "onTrack" });
    });

    it("prepares a deck's cards for planning, suspended ones left out", async () => {
      const [first] = await db.getFlashcardsByDeck(deckId);
      await db.suspendCard(first.id);
      await learn(4);
      const stats = new StatisticsService(db, DEFAULT_SETTINGS);
      const study = await stats.getGoalStudy([deckId], NOW);
      if (!study) throw new Error("nothing to plan");
      expect(study).toMatchObject({ today: TODAY, total: 19, seen: 4, learnedToday: 4, reviewedToday: [], newOrder: "created" });
      expect(study.decks.map((deck) => [deck.unseen, deck.deck.cards.length])).toEqual([[15, 4]]);
      expect(planGoal(study, terms(10), undefined, 1)).toMatchObject({ cards: 19, seen: 19, newPerDay: 3 });
      expect(await stats.getGoalStudy([], NOW)).toBeNull();
    });

    it("puts cards on the level their last review saved, for the plan as for the list", async () => {
      await learn(20);
      const at = async (stability: number) => {
        await db.executeSql("UPDATE flashcards SET stability = ? WHERE deck_id = ?", [stability, deckId]);
        const goal = terms(20, { level: "young", minutes: 30 });
        await writeStudyGoal(db, scope, goal, NOW.toISOString());
        const study = await new StatisticsService(db, DEFAULT_SETTINGS).getGoalStudy([deckId], NOW);
        if (!study) throw new Error("nothing to plan");
        const [entry] = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW);
        return { onLevel: entry.onLevel, passed: entry.day === "passed", there: planGoal(study, goal, undefined, 1).load.length === 0 };
      };
      // The history alone would put these on the level.
      expect(await at(0.5)).toEqual({ onLevel: 0, passed: false, there: false });
      expect(await at(5)).toEqual({ onLevel: 20, passed: true, there: true });
    });

    it("reaches a level with the goal's own share of the cards, whatever the decks' retention", async () => {
      await learn(12);
      await db.executeSql("UPDATE flashcards SET stability = 5 WHERE deck_id = ? AND state <> 'new'", [deckId]);
      const reached = async (levelShare: number, retention: number) => {
        await db.executeSql("UPDATE deckprofiles SET fsrs_request_retention = ?", [retention]);
        const goal = terms(20, { level: "young", levelShare, minutes: 30 });
        await writeStudyGoal(db, scope, goal, NOW.toISOString());
        const study = await new StatisticsService(db, DEFAULT_SETTINGS).getGoalStudy([deckId], NOW);
        if (!study) throw new Error("nothing to plan");
        const [entry] = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map(), NOW);
        return [entry.day === "passed", planGoal(study, goal, undefined, 1).load.length === 0];
      };
      // 12 of 20 cards are on the level.
      for (const retention of [0.8, 0.95]) {
        expect(await reached(0.6, retention)).toEqual([true, true]);
        expect(await reached(0.65, retention)).toEqual([false, false]);
      }
    });

    it("reads the usual study days from the last four weeks", async () => {
      const stats = new StatisticsService(db, DEFAULT_SETTINGS);
      expect(await stats.getStudyWeekdays(NOW)).toEqual([]);
      // One weekday twice, another once.
      for (const ago of [8, 15, 12]) await learn(1, ago);
      expect(await stats.getStudyWeekdays(NOW)).toEqual([weekdayOf(dateAfter(TODAY, -8))]);
    });

    describe("in a session", () => {
      let second: string;

      /** Marks the deck's first `count` new cards as learned long ago and due `dueIn` days from now. */
      async function due(id: string, count: number, dueIn: number): Promise<void> {
        const at = new Date(NOW.getTime() + dueIn * DAY).toISOString();
        const before = new Date(NOW.getTime() - 40 * DAY).toISOString();
        const cards = (await db.getFlashcardsByDeck(id)).filter((card) => card.state === "new");
        for (const card of cards.slice(0, count)) {
          await db.executeSql("UPDATE flashcards SET state = 'review', stability = 10, difficulty = 5, last_reviewed = ?, due_date = ? WHERE id = ?", [before, at, card.id]);
        }
      }

      /** Studies the goal's session to its end and gives each card's deck and kind in turn. */
      async function study(fill: Partial<GoalFill>, minutes: number | null = null): Promise<{ deck: string; kind: string }[]> {
        await writeStudyGoal(db, "folder:Maths", terms(20, { minutes, fill: { ...DEFAULT_GOAL_FILL, ...fill } }), NOW.toISOString());
        const [entry] = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map());
        const options = goalSession(entry);
        if (!options) throw new Error("nothing to study");
        const [{ id: profileId }] = await db.getAllProfiles();
        const profile = await db.getProfileById(profileId);
        if (!profile) throw new Error("no profile");
        const group = {
          type: "group" as const,
          tag: "",
          name: "Maths",
          deckIds: entry.deckIds,
          profile,
          lastReviewed: null,
          created: NOW.toISOString(),
          modified: NOW.toISOString(),
        };
        const scheduler = new Scheduler(db, DEFAULT_SETTINGS, { createBackup: async () => undefined });
        const { sessionId } = await scheduler.startReviewSessionForDeckGroup(group, new Date(), 25, options);
        scheduler.setCurrentSession(sessionId);
        const seen: { deck: string; kind: string }[] = [];
        for (let i = 0; i < 100; i++) {
          const card = await scheduler.getNextForDeckGroup(new Date(), group);
          if (!card) break;
          const kind = card.state === "new" ? "new" : card.dueDate < entry.lateBefore ? "late" : "due";
          seen.push({ deck: card.deckId === second ? "b" : "a", kind });
          await scheduler.rate(card.id, "easy", 4000);
        }
        return seen;
      }
      const kinds = (seen: { kind: string }[]) => ["due", "late", "new"].map((kind) => seen.filter((card) => card.kind === kind).length);

      beforeEach(async () => {
        second = await db.createDeck(testDeck({ id: "deck_second", filepath: "Maths/Algebra.md" }));
        await syncNote(db, second, note(40, "Rule"));
        // Due this very study day, and three days before it.
        const hours = (NOW.getTime() - studyDayStart(NOW, DEFAULT_SETTINGS.review.nextDayStartsAt).getTime()) / DAY;
        await due(deckId, 4, -hours / 2);
        await due(second, 28, -3);
      });

      it("brings today's part of each kind, in the goal's order", async () => {
        // 28 late cards over 14 days, and 28 new cards over 18 days.
        const seen = await study({});
        expect(kinds(seen)).toEqual([4, 2, 2]);
        expect(seen.map(({ kind }) => kind).join(" ")).toBe("due due due due late late new new");
        const other = await loadGoalEntries(db, DEFAULT_SETTINGS, new Map());
        expect(other[0]).toMatchObject({ day: "done", newLeft: 0, due: 0, late: 0, open: { late: 26 } });
      });

      it("puts new cards or late ones first when the goal says so", async () => {
        const newFirst = await study({ order: ["due", "new", "late"] });
        expect(newFirst.map(({ kind }) => kind).join(" ")).toBe("due due due due new new late late");
      });

      it("takes new cards from every deck in step, or from one after another", async () => {
        const decksOf = (seen: { deck: string; kind: string }[]) => seen.filter(({ kind }) => kind === "new").map(({ deck }) => deck);
        // 16 new cards in the first deck and 12 in the second one.
        const together = decksOf(await study({ newCards: 7, lateDays: null }));
        expect(["a", "b"].map((deck) => together.filter((each) => each === deck).length)).toEqual([4, 3]);
      });

      it("finishes one deck before the next when asked to", async () => {
        const seen = await study({ newCards: 14, together: false });
        const fresh = seen.filter(({ kind }) => kind === "new").map(({ deck }) => deck);
        expect(new Set(fresh.slice(0, 12)).size).toBe(1);
      });
    });
  });
}
