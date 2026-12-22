import { AnchorStamper } from "../../services/AnchorStamper";
import type { NoteAccess } from "../../services/NoteAccess";
import { cardIdForKey } from "../../utils/anchors";
import { generateFlashcardId, generateReverseFlashcardId } from "../../utils/hash";
import type { IDatabaseService, ParseOptions } from "../../index";
import { type ConformanceHost, testDeck } from "./harness";

const PARSE: ParseOptions = { headerLevels: [2, 3], cloze: true, reverseTag: "reverse" };
const NOTE = "## Words #reverse\nParent\n### Hund\nDog\n### Gap\nA ==hole==\n## After\nPlain\n";

/** A heading's reverse tag makes the same reverse cards, ids and tokens on every surface. */
export function describeReverseTag(host: ConformanceHost): void {
  describe(`reverse tag (${host.label})`, () => {
    let db: IDatabaseService;
    let deckId: string;
    const files: Record<string, string> = {};
    const notes: NoteAccess = {
      read: async (path) => files[path] ?? null,
      process: async (path, edit) => {
        files[path] = edit(files[path]);
      },
      mtime: async () => 1,
      readProperty: async () => null,
      writeProperty: async () => {},
    };

    const sync = async (content: string): Promise<string[]> => {
      files["Words.md"] = content;
      const deck = await db.getDeckWithProfile(deckId);
      if (!deck) throw new Error("no deck");
      await db.syncFlashcardsForDeck({
        deckId,
        deckName: deck.name,
        deckFilepath: deck.filepath,
        deckConfig: deck.profile,
        fileContent: content,
        parseOptions: PARSE,
      });
      return (await db.getFlashcardsByDeck(deckId)).filter((c) => c.id.startsWith("rcard_")).map((c) => c.id).sort();
    };

    beforeEach(async () => {
      db = await host.open();
      deckId = await db.createDeck(testDeck({ filepath: "Words.md" }));
    });
    afterEach(async () => {
      await host.close(db);
    });

    it("reverses the tagged heading's card and its subheadings' cards, but no cloze", async () => {
      expect(await sync(NOTE)).toEqual([generateReverseFlashcardId("Words"), generateReverseFlashcardId("Hund")].sort());
      const hund = await db.getFlashcardById(generateFlashcardId("Hund"));
      expect(hund?.tags).toEqual([]);
    });

    it("drops the reverses with the tag and brings them back with the same ids", async () => {
      const made = await sync(NOTE);
      expect(await sync(NOTE.replace(" #reverse", ""))).toEqual([]);
      expect(await sync(NOTE)).toEqual(made);
    });

    it("stamps a tagged heading's card and its reverse as one pair, so both survive a new front", async () => {
      const made = await sync(NOTE);
      const stamper = new AnchorStamper(notes, db);
      const card = await db.getFlashcardById(generateFlashcardId("Hund"));
      if (!card) throw new Error("no card");
      expect((await stamper.ensureAnchored(card)).ok).toBe(true);
      const token = /### Hund\nDog\n%%dk:h:([a-z0-9]+)%%/.exec(files["Words.md"])?.[1];
      expect(cardIdForKey(`h:${token}:rev`)).toBe(generateReverseFlashcardId("Hund"));
      expect(await sync(files["Words.md"].replace("### Hund", "### der Hund"))).toEqual(made);
    });
  });
}
