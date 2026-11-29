import { encodeAnchorValue } from "../../utils/anchors";
import {
  generateClozeFlashcardId,
  generateFlashcardId,
  generateReverseFlashcardId,
} from "../../utils/hash";
import { inlineDelimiterChange } from "../../services/InlineCards";
import type { Flashcard, IDatabaseService, ParseOptions } from "../../index";
import { type ConformanceHost, testDeck } from "./harness";

const DEFAULTS = { oneWay: "::", twoWay: ":::" };
const SEMI = { oneWay: ";;", twoWay: ";;;" };

function options(inline: ParseOptions["inline"]): ParseOptions {
  return { headerLevels: 2, cloze: true, inline };
}

async function sync(db: IDatabaseService, deckId: string, content: string, parse: ParseOptions): Promise<void> {
  const deck = await db.getDeckWithProfile(deckId);
  if (!deck) throw new Error(`no deck ${deckId}`);
  await db.syncFlashcardsForDeck({
    deckId,
    deckName: deck.name,
    deckFilepath: deck.filepath,
    deckConfig: deck.profile,
    fileContent: content,
    parseOptions: parse,
  });
}

async function cards(db: IDatabaseService, deckId: string): Promise<Flashcard[]> {
  return (await db.getFlashcardsByDeck(deckId)).sort((a, b) => a.id.localeCompare(b.id));
}

async function logCount(db: IDatabaseService, flashcardId: string): Promise<number> {
  const rows = await db.querySql<{ n: number }>(
    "SELECT COUNT(*) AS n FROM review_logs WHERE flashcard_id = ?",
    [flashcardId],
    { asObject: true }
  );
  return rows[0]?.n ?? 0;
}

async function review(db: IDatabaseService, flashcardId: string, reviewedAt: string): Promise<void> {
  await db.createReviewLog({
    flashcardId,
    lastReviewedAt: reviewedAt,
    reviewedAt,
    rating: 3,
    ratingLabel: "good",
    oldState: "new",
    oldRepetitions: 0,
    oldLapses: 0,
    oldStability: 0,
    oldDifficulty: 5,
    newState: "review",
    newRepetitions: 1,
    newLapses: 0,
    newStability: 3,
    newDifficulty: 5,
    oldIntervalMinutes: 0,
    newIntervalMinutes: 4320,
    oldDueAt: reviewedAt,
    newDueAt: reviewedAt,
    elapsedDays: 0,
    retrievability: 1,
    requestRetention: 0.9,
    profile: "STANDARD",
    maximumIntervalDays: 36500,
    minMinutes: 1,
    fsrsWeightsVersion: "test",
    schedulerVersion: "test",
  });
}

/** `Question::Answer` lines are table and cloze cards with front-based ids, the same on every surface. */
export function describeInlineCards(host: ConformanceHost): void {
  describe(`inline cards (${host.label})`, () => {
    let db: IDatabaseService;
    let deckId: string;

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ filepath: "Inline.md" }));
    });
    afterEach(async () => {
      await host.close(db);
    });

    it("stores inline cards as table and cloze cards with the table rows' ids", async () => {
      await sync(db, deckId, "## S\nQ::A\nTwo?:::Ways\nCity::==Paris==\n", options(DEFAULTS));
      const ids = (await cards(db, deckId)).map((c) => [c.id, c.type]);
      expect(ids).toEqual(
        [
          [generateFlashcardId("Q"), "table"],
          [generateFlashcardId("Two?"), "table"],
          [generateReverseFlashcardId("Two?"), "table"],
          [generateClozeFlashcardId("City", "Paris", 0), "cloze"],
        ].sort((a, b) => a[0].localeCompare(b[0]))
      );
    });

    it("gives an inline line the id its table row would have", async () => {
      await sync(db, deckId, "## T\n| Front | Back |\n| --- | --- |\n| Q | A |\n", options(undefined));
      const [row] = await cards(db, deckId);
      await sync(db, deckId, "## T\nQ::A\n", options(DEFAULTS));
      const [line] = await cards(db, deckId);
      expect(line.id).toBe(row.id);
    });

    it("brings the heading card back with its history when inline cards are turned off", async () => {
      const note = "## Heading\nSome prose\nQ::A\n";
      await sync(db, deckId, note, options(undefined));
      const heading = generateFlashcardId("Heading");
      await review(db, heading, "2026-09-01T10:00:00.000Z");

      await sync(db, deckId, note, options(DEFAULTS));
      expect((await cards(db, deckId)).map((c) => c.id)).toEqual([generateFlashcardId("Q")]);
      expect(await logCount(db, heading)).toBe(1);

      await sync(db, deckId, note, options(undefined));
      const back = await db.getFlashcardById(heading);
      expect(back?.state).toBe("review");
    });

    it("drops old-delimiter cards on a change and restores them on switching back", async () => {
      const note = "## S\nQ1::A1\nQ2;;A2\n";
      await sync(db, deckId, note, options(DEFAULTS));
      const q1 = generateFlashcardId("Q1");
      await review(db, q1, "2026-09-01T10:00:00.000Z");
      const change = inlineDelimiterChange(note, options(DEFAULTS), options(SEMI));
      expect(change).toEqual({ stop: 1, start: 1 });

      await sync(db, deckId, note, options(SEMI));
      expect((await cards(db, deckId)).map((c) => c.front)).toEqual(["Q2"]);
      expect(await logCount(db, q1)).toBe(1);

      await sync(db, deckId, note, options(DEFAULTS));
      expect((await db.getFlashcardById(q1))?.state).toBe("review");
    });

    it("keeps a card's id when its line is rewritten with the new delimiter and its token", async () => {
      const id = generateFlashcardId("Old question");
      const value = encodeAnchorValue("a", [id])!;
      await sync(db, deckId, `## S\nOld question::A %%dk:t:${value}%%\n`, options(DEFAULTS));
      await sync(db, deckId, `## S\nNew question;;A %%dk:t:${value}%%\n`, options(SEMI));
      expect((await cards(db, deckId)).map((c) => [c.id, c.front])).toEqual([[id, "New question"]]);
    });

    it("ends two-way cards when only the two-way delimiter changes", async () => {
      const note = "## S\nQ:::A\n";
      await sync(db, deckId, note, options(DEFAULTS));
      expect(await cards(db, deckId)).toHaveLength(2);
      await sync(db, deckId, note, options({ oneWay: "::", twoWay: ";;;" }));
      const left = await cards(db, deckId);
      expect(left.map((c) => c.type)).toEqual(["header-paragraph"]);
    });

    it("adds the reverse for `:::` whatever the note's reverse setting", async () => {
      await sync(db, deckId, "## S\nQ:::A\nOne::Way\n", options(DEFAULTS));
      const ids = (await cards(db, deckId)).map((c) => c.id);
      expect(ids).toContain(generateReverseFlashcardId("Q"));
      expect(ids).not.toContain(generateReverseFlashcardId("One"));
    });
  });
}
