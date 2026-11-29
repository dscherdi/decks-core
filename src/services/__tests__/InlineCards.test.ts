import {
  buildInlineLine,
  carryInlineToken,
  countInlineCards,
  inlineDelimiterChange,
  locateCardHost,
  validateInlineEdit,
} from "../InlineCards";
import { AnchorStamper } from "../AnchorStamper";
import { FlashcardParser, type ParseOptions, type ParsedFlashcard } from "../FlashcardParser";
import type { NoteAccess } from "../NoteAccess";
import type { IDatabaseService } from "../../database/DatabaseService.interface";
import { DEFAULT_DECK_PROFILE, type DeckWithProfile, type Flashcard } from "../../database/types";
import { cardIdForKey, decodeAnchorValue, encodeAnchorValue } from "../../utils/anchors";
import { generateClozeFlashcardId, generateFlashcardId, generateReverseFlashcardId } from "../../utils/hash";

const inline = { oneWay: "::", twoWay: ":::" };
const options: ParseOptions = { headerLevels: 2, cloze: true, inline };

function card(parsed: Partial<Flashcard> & Pick<Flashcard, "front" | "back" | "type">): Flashcard {
  const now = new Date().toISOString();
  return {
    id: generateFlashcardId(parsed.front),
    deckId: "deck_1",
    sourceFile: "Note.md",
    contentHash: "h",
    breadcrumb: "",
    notes: "",
    tags: [],
    hint: "",
    clozeText: null,
    clozeOrder: null,
    anchor: null,
    state: "new",
    dueDate: now,
    interval: 0,
    repetitions: 0,
    difficulty: 5,
    stability: 0,
    lapses: 0,
    lastReviewed: null,
    suspendedAt: null,
    buriedUntil: null,
    created: now,
    modified: now,
    ...parsed,
  };
}

describe("locateCardHost", () => {
  const lines = ["# Bio", "## Cells", "Prose", "  - Where?::Here", "## Table", "| Front | Back |", "| --- | --- |", "| Row | b |"];

  it("finds an inline card's line inside its heading's section", () => {
    const host = locateCardHost(lines, card({ front: "Where?", back: "Here", type: "table", breadcrumb: "Bio > Cells" }), options);
    expect(host).toMatchObject({ kind: "inline", start: 3, end: 4 });
    expect(host?.split).toMatchObject({ indent: "  ", marker: "- " });
  });

  it("finds a reverse card by its note card, turned round", () => {
    const turned = card({ id: generateReverseFlashcardId("Where?"), front: "Where?", back: "Here", type: "table" });
    expect(locateCardHost(lines, turned, options)?.start).toBe(3);
  });

  it("tells table rows and headings apart", () => {
    expect(locateCardHost(lines, card({ front: "Row", back: "b", type: "table", breadcrumb: "Bio > Table" }), options)?.kind).toBe("table-row");
    const plain = ["## Q", "answer"];
    expect(locateCardHost(plain, card({ front: "Q", back: "answer", type: "header-paragraph" }), options)?.kind).toBe("heading");
  });

  it("reads a canvas node as one section", () => {
    const node = ["Capital?::Paris"];
    expect(locateCardHost(node, card({ front: "Capital?", back: "Paris", type: "table" }), options, { wholeText: true })?.kind).toBe("inline");
  });
});

describe("counts", () => {
  it("counts sections, lines, cards and the heading cards they replace", () => {
    const note = "## A\nprose\nQ1:::A1\nQ2::==x== ==y==\n\n## B\nplain\n";
    // Without inline cards, section A's two highlights are two heading cloze cards.
    expect(countInlineCards(note, options)).toEqual({ sections: 1, lines: 2, cards: 4, headingCards: 2 });
    expect(countInlineCards(note, { ...options, cloze: false }).headingCards).toBe(1);
  });

  it("leaves out canvas nodes joined by an edge, as the extractor does", () => {
    const board = JSON.stringify({
      nodes: [
        { id: "a", type: "text", text: "Q1::A1", x: 0, y: 0, width: 1, height: 1 },
        { id: "b", type: "text", text: "Q2:::A2", x: 0, y: 0, width: 1, height: 1 },
        { id: "c", type: "text", text: "end", x: 0, y: 0, width: 1, height: 1 },
      ],
      edges: [{ id: "e", fromNode: "b", toNode: "c" }],
    });
    expect(countInlineCards(board, options, true)).toMatchObject({ sections: 1, cards: 1 });
    expect(countInlineCards(board, options, true, false)).toMatchObject({ sections: 2, cards: 3 });
    expect(inlineDelimiterChange(board, options, { ...options, inline: { oneWay: ";;", twoWay: ";;;" } }, true)).toEqual({
      stop: 1,
      start: 0,
    });
  });

  it("matches what the parser gives under each delimiter", () => {
    const note = "## S\nA::1\nB;;2\nC:::3\n";
    expect(inlineDelimiterChange(note, options, { ...options, inline: { oneWay: ";;", twoWay: ":::" } })).toEqual({
      stop: 1,
      start: 1,
    });
  });
});

describe("validateInlineEdit", () => {
  const edit = (question: string, answer = "A", bidirectional = false) => ({ question, answer, notes: "", bidirectional });
  it.each([
    [edit(""), "empty_question"],
    [edit("Q", " "), "empty_answer"],
    [edit("Q\nmore"), "question_newline"],
    [edit("C3::C4?"), "question_delimiter"],
    [edit("Why:"), "question_delimiter"],
    [edit("Q", ":A"), "question_delimiter"],
    [edit("`C3::C4`?"), null],
    [edit("Q", "A::B"), null],
  ])("%j", (value, refusal) => {
    expect(validateInlineEdit(value, inline)).toBe(refusal);
  });
});

describe("buildInlineLine", () => {
  it("keeps indentation, marker, spacing, tags, SR comment and block id, token last", () => {
    const original = "  - Q :: A #tag %%old%% <!--SR:!2026-01-01,1,250--> %%dk:t:0a6000abc%% ^blk";
    const line = buildInlineLine(
      original,
      { question: "Q2", answer: "one\ntwo", notes: "new note", bidirectional: true },
      inline,
      { role: "t", id: "0a6000abc" }
    );
    expect(line).toBe("  - Q2 ::: one<br>two %%new note%% #tag <!--SR:!2026-01-01,1,250--> %%dk:t:0a6000abc%% ^blk");
  });
});

describe("carryInlineToken", () => {
  const id = generateFlashcardId("Q");
  it("turns `a` into `b` with an empty reverse slot, and back", () => {
    const a = encodeAnchorValue("a", [id])!;
    const toB = carryInlineToken(`Q::A %%dk:t:${a}%%`, ["Q", "A"], ["Q", "A"], true);
    expect(decodeAnchorValue(toB!.id)).toEqual({ kind: "b", ids: [id, null] });
    const b = encodeAnchorValue("b", [id, generateReverseFlashcardId("Q")])!;
    const toA = carryInlineToken(`Q:::A %%dk:t:${b}%%`, ["Q", "A"], ["Q", "A"], false);
    expect(decodeAnchorValue(toA!.id)).toEqual({ kind: "a", ids: [id] });
  });

  it("refits a packed cloze value to the remaining deletions", () => {
    const p = encodeAnchorValue("p", ["ccard_one", "ccard_two"])!;
    const carried = carryInlineToken(`Q::==a== ==b== %%dk:t:${p}%%`, ["Q", "==a== ==b=="], ["Q", "==b== new"], false);
    expect(decodeAnchorValue(carried!.id)?.ids).toEqual(["ccard_two"]);
  });
});

function memoryNotes(files: Record<string, string>): NoteAccess {
  return {
    read: async (p) => files[p] ?? null,
    process: async (p, edit) => {
      if (files[p] !== undefined) files[p] = edit(files[p]);
    },
    mtime: async () => 1,
    readProperty: async () => null,
    writeProperty: async () => {},
  };
}

class FakeDb {
  bindings = new Map<string, string>();
  async getAnchorBinding(anchor: string): Promise<string | null> {
    return this.bindings.get(anchor) ?? null;
  }
  async insertAnchorBindings(rows: { anchor: string; flashcardId: string }[]): Promise<void> {
    for (const row of rows) if (!this.bindings.has(row.anchor)) this.bindings.set(row.anchor, row.flashcardId);
  }
  async setFlashcardAnchor(): Promise<void> {}
  async getFlashcardById(): Promise<Flashcard | null> {
    return null;
  }
  async getDeckLastSyncedMtime(): Promise<number> {
    return 0;
  }
  async setDeckLastSyncedMtime(): Promise<void> {}
  async getDeckWithProfile(): Promise<DeckWithProfile> {
    return {
      id: "deck_1",
      name: "Note",
      filepath: "Note.md",
      tag: "#decks",
      lastReviewed: null,
      created: "",
      modified: "",
      profileId: "p",
      profile: { ...DEFAULT_DECK_PROFILE, id: "p", created: "", modified: "", inlineCardsEnabled: true },
    } as DeckWithProfile;
  }
}

function toCard(parsed: ParsedFlashcard): Flashcard {
  const id =
    parsed.type === "cloze"
      ? generateClozeFlashcardId(parsed.front, parsed.clozeText ?? "", parsed.clozeOrder ?? 0)
      : generateFlashcardId(parsed.front);
  return card({ ...parsed, id, clozeText: parsed.clozeText ?? null, clozeOrder: parsed.clozeOrder ?? null });
}

describe("AnchorStamper inline cards", () => {
  async function stamp(note: string, pick: (cards: ParsedFlashcard[]) => ParsedFlashcard, reverse = false) {
    const files = { "Note.md": note };
    const stamper = new AnchorStamper(memoryNotes(files), new FakeDb() as unknown as IDatabaseService, undefined, () => ({}));
    const parsed = pick(FlashcardParser.parseFlashcardsFromContent(note, options));
    let target = toCard(parsed);
    if (reverse) target = card({ id: generateReverseFlashcardId(parsed.front), front: parsed.back, back: parsed.front, type: "table" });
    const result = await stamper.stampFileBatch("Note.md", [target]);
    return { files, result, target };
  }

  it("writes an `a` token at the end of a one-way line", async () => {
    const { files, result, target } = await stamp("## S\n- Q::A ^ref\n", (c) => c[0]);
    expect(result.outcomes[0].ok).toBe(true);
    expect(files["Note.md"]).toMatch(/^- Q::A %%dk:t:0a[0-9a-z]+%% \^ref$/m);
    const [after] = FlashcardParser.parseFlashcardsFromContent(files["Note.md"], options);
    expect(cardIdForKey(after.anchorKey!)).toBe(target.id);
  });

  it("writes a `b` token for a two-way line from its reverse card", async () => {
    const { files, result, target } = await stamp("## S\nQ:::A\n", (c) => c[0], true);
    expect(result.outcomes[0].ok).toBe(true);
    const value = /%%dk:t:([0-9a-z]+)%%/.exec(files["Note.md"])![1];
    expect(decodeAnchorValue(value)?.kind).toBe("b");
    expect(cardIdForKey(`t:${value}:rev`)).toBe(target.id);
  });

  it("writes a `p` token for a cloze line", async () => {
    const { files, result, target } = await stamp("## S\nQ::==a== and ==b==\n", (c) => c[1]);
    expect(result.outcomes[0].ok).toBe(true);
    const value = /%%dk:t:([0-9a-z]+)%%/.exec(files["Note.md"])![1];
    expect(decodeAnchorValue(value)?.kind).toBe("p");
    expect(cardIdForKey(`t:${value}#1`)).toBe(target.id);
  });

  it("refuses a stale line", async () => {
    const files = { "Note.md": "## S\nQ::Changed\n" };
    const stamper = new AnchorStamper(memoryNotes(files), new FakeDb() as unknown as IDatabaseService, undefined, () => ({}));
    const result = await stamper.stampFileBatch("Note.md", [card({ front: "Q", back: "Old", type: "table" })]);
    expect(result.outcomes[0]).toEqual({ ok: false, reason: "stale" });
    expect(files["Note.md"]).toBe("## S\nQ::Changed\n");
  });
});
