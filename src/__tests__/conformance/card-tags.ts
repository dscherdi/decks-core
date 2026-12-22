import type { FilterDefinition, IDatabaseService, ILogger, SyncLogEntry } from "../../index";
import { evaluateFilter } from "../../services/FilterEvaluator";
import { loadCardTags, withOwnTags } from "../../services/card-tags";
import { CustomDeckService } from "../../services/CustomDeckService";
import { applyOp } from "../../services/SyncLog.handlers";
import { type ConformanceHost, syncNote, testDeck } from "./harness";

const NOTE = "## Cells #bio\n\n| Front | Back |\n| --- | --- |\n| Ribosome | Proteins |\n| Lysosome | Waste |\n\n## Newton\n\nForce.\n";
const quiet: ILogger = { debug: () => {}, error: () => {} };

function entry(cards: string[], add: string[], remove: string[], at: string): SyncLogEntry {
  return { hlc: [Date.parse(at), 0, "remote-dev"], s: 1, v: 1, o: "card_tags", p: { cards, add, remove, at } };
}

const byTag = (value: string, operator: "contains" | "not_contains" = "contains"): FilterDefinition => ({
  version: 1,
  logic: "AND",
  rules: [{ field: "tags", operator, value }],
});

/** Tags put on cards: kept through syncs, filtered like a note's tags, and never written to the note. */
export function describeCardTags(host: ConformanceHost): void {
  describe(`card tags (${host.label})`, () => {
    let db: IDatabaseService;
    let deckId: string;
    let id: (front: string) => string;

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ filepath: "/test/tags.md" }));
      await syncNote(db, deckId, NOTE);
      const cards = await db.getFlashcardsByDeck(deckId);
      id = (front) => {
        const card = cards.find((c) => c.front === front);
        if (!card) throw new Error(`no card ${front}`);
        return card.id;
      };
    });
    afterEach(async () => {
      await host.close(db);
    });

    const own = async (front: string): Promise<string[]> => (await loadCardTags(db)).get(id(front)) ?? [];

    it("tags one table row and leaves its section alone", async () => {
      await db.changeCardTags([id("Ribosome")], { add: ["exam", "hard"] });
      expect(await own("Ribosome")).toEqual(["exam", "hard"]);
      expect(await own("Lysosome")).toEqual([]);
      await db.changeCardTags([id("Ribosome")], { remove: ["hard"] });
      expect(await own("Ribosome")).toEqual(["exam"]);
    });

    it("keeps them when the note is synced again", async () => {
      await db.changeCardTags([id("Ribosome")], { add: ["exam"] });
      await syncNote(db, deckId, NOTE.replace("Proteins", "Makes proteins"));
      expect(await own("Ribosome")).toEqual(["exam"]);
      expect((await db.getFlashcardById(id("Ribosome")))?.tags).toEqual(["bio"]);
    });

    it("filters by them in SQL and in memory alike", async () => {
      await db.changeCardTags([id("Ribosome"), id("Newton")], { add: ["exam"] });
      const service = new CustomDeckService(db);
      const cards = withOwnTags(await db.getFlashcardsByDeck(deckId), await loadCardTags(db));
      const inMemory = (def: FilterDefinition) => cards.filter((c) => evaluateFilter(c, def, { deckTagMap: new Map() })).length;
      for (const [def, count] of [[byTag("exam"), 2], [byTag("bio"), 2], [byTag("exam", "not_contains"), 1], [byTag("none"), 0]] as const) {
        expect(await service.previewFilter(def)).toBe(count);
        expect(inMemory(def)).toBe(count);
      }
    });

    it("takes another device's change only when it is newer", async () => {
      const card = id("Newton");
      await applyOp(db, "remote-dev", entry([card], ["exam"], [], "2026-03-02T00:00:00.000Z"), quiet);
      await applyOp(db, "remote-dev", entry([card], [], ["exam"], "2026-03-01T00:00:00.000Z"), quiet);
      expect(await own("Newton")).toEqual(["exam"]);
      await applyOp(db, "remote-dev", entry([card], [], ["exam"], "2026-03-03T00:00:00.000Z"), quiet);
      expect(await own("Newton")).toEqual([]);
    });

    it("lets an undo in the same moment win", async () => {
      await db.changeCardTags([id("Newton")], { add: ["exam"] });
      await db.changeCardTags([id("Newton")], { remove: ["exam"] });
      expect(await own("Newton")).toEqual([]);
    });
  });
}
