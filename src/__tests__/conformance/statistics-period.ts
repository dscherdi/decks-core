import { StatisticsService } from "../../services/StatisticsService";
import { CustomDeckService } from "../../services/CustomDeckService";
import { findScope } from "../../utils/stats-scope";
import { DEFAULT_SETTINGS } from "../../settings";
import type { Flashcard, IDatabaseService, ReviewLog } from "../../index";
import { REVIEW_QUARTER_HOURS_STATE_SQL, REVIEW_QUARTER_HOURS_TRIGGERS, reviewQuarterHoursState } from "../../database/review-quarter-hours";
import type { SchemaEntry } from "../../database/kept-sums";
import { type ConformanceHost, syncNote, table, testDeck } from "./harness";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-15T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

interface Side {
  state: "new" | "review";
  stability: number;
  intervalDays: number;
}

function reviewLog(id: string, card: string, at: Date, from: Side, to: Side, rating: 1 | 2 | 3 | 4): ReviewLog {
  const labels = ["again", "hard", "good", "easy"] as const;
  return {
    id,
    flashcardId: card,
    lastReviewedAt: at.toISOString(),
    reviewedAt: at.toISOString(),
    rating,
    ratingLabel: labels[rating - 1],
    timeElapsedMs: 5000,
    oldState: from.state,
    oldRepetitions: from.state === "new" ? 0 : 1,
    oldLapses: 0,
    oldStability: from.stability,
    oldDifficulty: 5,
    newState: to.state,
    newRepetitions: 1,
    newLapses: 0,
    newStability: to.stability,
    newDifficulty: 5,
    oldIntervalMinutes: Math.round(from.intervalDays * 1440),
    newIntervalMinutes: Math.round(to.intervalDays * 1440),
    oldDueAt: at.toISOString(),
    newDueAt: new Date(at.getTime() + to.intervalDays * DAY).toISOString(),
    elapsedDays: from.intervalDays,
    retrievability: 0.9,
    requestRetention: 0.9,
    profile: "STANDARD",
    maximumIntervalDays: 36500,
    minMinutes: 1,
    fsrsWeightsVersion: "test",
    schedulerVersion: "test",
  };
}

const fresh: Side = { state: "new", stability: 0, intervalDays: 0 };

/** Period retention, knowledge over time, the due forecast and trouble cards, read from the same rows everywhere. */
export function describeStatisticsPeriod(host: ConformanceHost): void {
  describe(`statistics over a period (${host.label})`, () => {
    let db: IDatabaseService;
    let stats: StatisticsService;
    let deckId: string;
    let card: Record<"a" | "b" | "c" | "d", Flashcard>;

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ filepath: "/test/statistics-period.md" }));
      await syncNote(db, deckId, table([["Alpha", "One"], ["Beta", "Two"], ["Gamma", "Three"], ["Delta", "Four"]]));
      const rows = await db.getFlashcardsByDeck(deckId);
      const byFront = (front: string) => {
        const row = rows.find((r) => r.front === front);
        if (!row) throw new Error(`no card ${front}`);
        return row;
      };
      card = { a: byFront("Alpha"), b: byFront("Beta"), c: byFront("Gamma"), d: byFront("Delta") };

      // Alpha: young 40 days ago, mature 20 days ago, strong 5 days ago.
      await db.insertReviewLog(reviewLog("l1", card.a.id, daysAgo(40), fresh, { state: "review", stability: 3, intervalDays: 3 }, 3));
      await db.insertReviewLog(
        reviewLog("l2", card.a.id, daysAgo(20), { state: "review", stability: 3, intervalDays: 3 }, { state: "review", stability: 30, intervalDays: 30 }, 3)
      );
      await db.insertReviewLog(
        reviewLog("l3", card.a.id, daysAgo(5), { state: "review", stability: 30, intervalDays: 30 }, { state: "review", stability: 100, intervalDays: 100 }, 3)
      );
      // Beta: first studied 10 days ago, still learning.
      await db.insertReviewLog(reviewLog("l4", card.b.id, daysAgo(10), fresh, { state: "review", stability: 0.5, intervalDays: 1 }, 3));
      await db.insertReviewLog(
        reviewLog("l5", card.b.id, daysAgo(3), { state: "review", stability: 0.5, intervalDays: 1 }, { state: "review", stability: 0.3, intervalDays: 1 }, 1)
      );
      // Delta: mastered at its first review, 60 days ago.
      await db.insertReviewLog(reviewLog("l6", card.d.id, daysAgo(60), fresh, { state: "review", stability: 400, intervalDays: 400 }, 4));

      await db.updateFlashcard(card.a.id, { state: "review", stability: 100, lapses: 2, dueDate: new Date(NOW.getTime() + 2 * DAY).toISOString() });
      await db.updateFlashcard(card.b.id, { state: "review", stability: 0.3, lapses: 5, dueDate: NOW.toISOString() });
      await db.updateFlashcard(card.c.id, { lapses: 9, suspendedAt: daysAgo(1).toISOString() });
      await db.updateFlashcard(card.d.id, { state: "review", stability: 400, dueDate: daysAgo(3).toISOString() });

      stats = new StatisticsService(db, DEFAULT_SETTINGS);
    });
    afterEach(async () => {
      await host.close(db);
    });

    it("counts retention, first studies and the target over the chosen days", async () => {
      const summary = await stats.getPeriodSummary([deckId], { start: daysAgo(30), end: NOW }, NOW);
      expect(summary.retention.young).toMatchObject({ passed: 1, total: 1 });
      expect(summary.retention.mature).toMatchObject({ passed: 1, total: 1 });
      expect(summary.learned).toBe(1);
      expect(summary.target).toBeCloseTo(90);
    });

    it("counts all time from the kept totals and every studied card", async () => {
      const summary = await stats.getPeriodSummary([deckId], { start: null, end: NOW }, NOW);
      expect(summary.retention.young).toMatchObject({ passed: 3, total: 3 });
      expect(summary.retention.mature).toMatchObject({ passed: 1, total: 1 });
      expect(summary.learned).toBe(3);
    });

    it("walks the levels back through the reviews", async () => {
      const points = await stats.getKnowledgeOverTime([deckId], { start: daysAgo(30), end: NOW }, NOW);
      expect(points).toHaveLength(31);
      expect(points[0].levels).toEqual({ learning: 0, young: 1, mature: 0, strong: 0, mastered: 1 });
      expect(points[15].levels).toEqual({ learning: 0, young: 0, mature: 1, strong: 0, mastered: 1 });
      expect(points[30].levels).toEqual({ learning: 1, young: 0, mature: 0, strong: 1, mastered: 1 });
    });

    it("starts all time at the first review", async () => {
      const points = await stats.getKnowledgeOverTime([deckId], { start: null, end: NOW }, NOW);
      expect(points[0].at).toBe(daysAgo(60).toISOString());
      expect(points[0].levels).toEqual({ learning: 0, young: 0, mature: 0, strong: 0, mastered: 1 });
      expect(points[points.length - 1].levels.strong).toBe(1);
    });

    it("walks back the reviews after a range that ended in the past", async () => {
      const points = await stats.getKnowledgeOverTime([deckId], { start: daysAgo(30), end: daysAgo(8) }, NOW);
      expect(points[points.length - 1].at).toBe(daysAgo(8).toISOString());
      expect(points[points.length - 1].levels).toEqual({ learning: 1, young: 0, mature: 1, strong: 0, mastered: 1 });
    });

    it("reads all time from the kept quarter hours as from the logs", async () => {
      const entries = await db.querySql<SchemaEntry>(REVIEW_QUARTER_HOURS_STATE_SQL, [], { asObject: true });
      expect(reviewQuarterHoursState(entries)).toBe("current");
      const first = new Date(daysAgo(60));
      first.setHours(0, 0, 0, 0);
      const read = async () => ({
        screen: await stats.getStatisticsScreen([deckId], { start: first, end: NOW }, 61, 365, NOW),
        knowledge: await stats.getKnowledgeOverTime([deckId], { start: null, end: NOW }, NOW),
      });
      const kept = await read();
      for (const name of REVIEW_QUARTER_HOURS_TRIGGERS) await db.executeSql(`DROP TRIGGER ${name}`);
      expect(await read()).toEqual(kept);
      expect(kept.screen.overall.answerButtons).toEqual({ again: 1, hard: 0, good: 4, easy: 1 });
      expect(kept.screen.activity.size).toBe(6);
      expect(kept.knowledge[0].levels).toEqual({ learning: 0, young: 0, mature: 0, strong: 0, mastered: 1 });
    });

    it("keeps late cards apart from the days ahead", async () => {
      const forecast = await stats.getDueForecast([deckId], 7, NOW);
      expect(forecast.late).toBe(1);
      expect(forecast.days.reduce((sum, day) => sum + day.dueCount, 0)).toBe(2);
    });

    it("lists unsuspended leeches, most lapses first", async () => {
      const trouble = await stats.getTroubleCards([deckId], 2);
      expect(trouble.total).toBe(2);
      expect(trouble.cards.map((c) => [c.front, c.lapses])).toEqual([
        ["Beta", 5],
        ["Alpha", 2],
      ]);
    });

    describe("custom decks", () => {
      let listed: { customDeckId: string };
      let filtered: { customDeckId: string };

      beforeEach(async () => {
        const custom = new CustomDeckService(db);
        const list = await custom.createCustomDeck("Alpha and Delta");
        await custom.addFlashcards(list.id, [card.a.id, card.d.id]);
        const filter = await custom.createFilterDeck("Lapsed", {
          version: 1,
          logic: "AND",
          rules: [{ field: "lapses", operator: "greater_than", value: "1" }],
        });
        listed = { customDeckId: list.id };
        filtered = { customDeckId: filter.id };
      });

      it("reads a listed deck's cards alone", async () => {
        const forecast = await stats.getDueForecast(listed, 7, NOW);
        expect(forecast.late).toBe(1);
        expect(forecast.days.reduce((sum, day) => sum + day.dueCount, 0)).toBe(1);
        expect((await stats.getTroubleCards(listed, 2)).cards.map((c) => c.front)).toEqual(["Alpha"]);
        expect(await stats.getOpenCards(listed, NOW)).toEqual({ due: 1, fresh: 0 });
        expect(await stats.getLevelsNow(listed, NOW)).toEqual({ new: 0, learning: 0, young: 0, mature: 0, strong: 1, mastered: 1 });
        expect(await stats.getFirstReviewYear(listed)).toBe(daysAgo(60).getFullYear());
        const points = await stats.getKnowledgeOverTime(listed, { start: daysAgo(30), end: NOW }, NOW);
        expect(points[30].levels).toEqual({ learning: 0, young: 0, mature: 0, strong: 1, mastered: 1 });
        const summary = await stats.getPeriodSummary(listed, { start: daysAgo(30), end: NOW }, NOW);
        expect(summary.retention.young).toMatchObject({ passed: 1, total: 1 });
        expect(summary.learned).toBe(0);
      });

      it("reads a filter deck's cards by its rules", async () => {
        expect(await stats.getCardCountsByMaturity(filtered)).toEqual({ new: 1, young: 1, mature: 1 });
        expect((await stats.getTroubleCards(filtered, 2)).cards.map((c) => c.front)).toEqual(["Beta", "Alpha"]);
      });

      it("reads the kept quarter hours for a custom deck as from the logs", async () => {
        const first = new Date(daysAgo(60));
        first.setHours(0, 0, 0, 0);
        const read = async () => ({
          screen: await stats.getStatisticsScreen(listed, { start: first, end: NOW }, 61, 365, NOW),
          knowledge: await stats.getKnowledgeOverTime(listed, { start: null, end: NOW }, NOW),
        });
        const kept = await read();
        for (const name of REVIEW_QUARTER_HOURS_TRIGGERS) await db.executeSql(`DROP TRIGGER ${name}`);
        expect(await read()).toEqual(kept);
        expect(kept.screen.overall.answerButtons).toEqual({ again: 0, hard: 0, good: 3, easy: 1 });
      });

      it("lists custom decks in the scope tree with their card counts", async () => {
        const tree = await stats.getScopeTree();
        expect(findScope(tree, `custom:${listed.customDeckId}`)?.cards).toBe(2);
        expect(findScope(tree, `custom:${filtered.customDeckId}`)?.cards).toBe(3);
      });
    });

    it("reads the answer buttons of explicit dates only", async () => {
      const screen = await stats.getStatisticsScreen([deckId], { start: daysAgo(30), end: daysAgo(12) }, 30, 365, NOW);
      expect(screen.overall.answerButtons).toEqual({ again: 0, hard: 0, good: 1, easy: 0 });
    });
  });
}
