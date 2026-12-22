import type { AiSession, AiSessionTurn, AiTurnAction } from "../../../database/types";
import { parseNotebook } from "../../../database/ai-rows";
import { addedColumnStatements } from "../../../database/added-columns";
import type { CardOrigin } from "../fixes";
import {
  deckNotebookSource,
  isDeckSource,
  studioDeckLine,
  readLabel,
  sourceTitle,
  actionInstruction,
  actionLabel,
  cardSourceKey,
  chatItems,
  withoutChat,
  latestOverview,
  notebookSources,
  primarySourceColumns,
  setLabel,
  sourceKeyFor,
  studioSets,
} from "../notebook";
import { roundsByTurn, threadFromTurns, turnsFromThread, type ThreadBlock } from "../thread";

const flashcards: AiTurnAction = { id: "flashcards", amount: "standard", sources: ["h1"], scope: "Describing data" };

function legacySession(over: Partial<AiSession> = {}): AiSession {
  return {
    id: "s1",
    sourceKind: "pdf",
    sourceRef: "textbook.pdf",
    sourceHash: "h1",
    selectedIds: ["c1"],
    deckId: null,
    profileId: null,
    model: null,
    spendCents: 0,
    turns: [],
    archived: false,
    touchedAt: "2026-12-17T00:00:00Z",
    created: "2026-12-17T00:00:00Z",
    modified: "2026-12-17T00:00:00Z",
    ...over,
  };
}

describe("notebook sources", () => {
  it("reads a session from before notebooks as one ticked source", () => {
    const [only, ...rest] = notebookSources(legacySession());
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ key: "h1", kind: "pdf", ref: "textbook.pdf", selectedIds: ["c1"], ticked: true });
  });

  it("keys notes by path and photos by group", () => {
    expect(sourceKeyFor("note", "Biology/Cells.md", null)).toBe("note:Biology/Cells.md");
    expect(sourceKeyFor("photos", "Whiteboard", "g1")).toBe("photos:g1");
  });

  it("keeps the first source in the columns older builds read", () => {
    const sources = notebookSources(legacySession());
    expect(primarySourceColumns(sources)).toEqual({
      sourceKind: "pdf",
      sourceRef: "textbook.pdf",
      sourceHash: "h1",
      selectedIds: ["c1"],
    });
    expect(primarySourceColumns([]).sourceRef).toBe("");
  });

  it("files a card from before notebooks under the first source", () => {
    const sources = notebookSources(legacySession());
    expect(cardSourceKey({ sourceKey: null }, sources)).toBe("h1");
    expect(cardSourceKey({ sourceKey: "note:x.md" }, sources)).toBe("note:x.md");
  });
});

describe("stored notebooks", () => {
  it("reads a notebook column and ignores anything else", () => {
    expect(parseNotebook('{"name":"Stats","sources":[]}')).toEqual({ name: "Stats", sources: [] });
    expect(parseNotebook(null)).toBeNull();
    expect(parseNotebook("[1,2]")).toBeNull();
    expect(parseNotebook("{not json")).toBeNull();
  });

  it("adds the notebook columns to tables that lack them, and only to tables that exist", () => {
    const statements = addedColumnStatements([], [], ["id", "turns"], ["id", "front"]);
    expect(statements).toEqual([
      "ALTER TABLE ai_sessions ADD COLUMN notebook TEXT",
      "ALTER TABLE ai_staged_cards ADD COLUMN source_key TEXT",
    ]);
    expect(addedColumnStatements([], [], [], [])).toEqual([]);
    expect(addedColumnStatements([], [], ["notebook"], ["source_key"])).toEqual([]);
  });

  it("prefers the notebook's sources over the old columns", () => {
    const sources = notebookSources(
      legacySession({
        notebook: {
          sources: [
            { key: "h1", kind: "pdf", ref: "textbook.pdf", hash: "h1", selectedIds: [], ticked: true, added: "x" },
            { key: "note:L3.md", kind: "note", ref: "L3.md", hash: null, selectedIds: [], ticked: false, added: "x" },
          ],
        },
      }),
    );
    expect(sources.map((s) => [s.key, s.ticked])).toEqual([
      ["h1", true],
      ["note:L3.md", false],
    ]);
  });
});

describe("actions", () => {
  it("labels sets by what made them", () => {
    expect(actionLabel(flashcards)).toBe("Flashcards · Describing data");
    expect(actionLabel({ id: "fill_gaps", sourceKey: null, ideas: [{ term: "a", page: 1 }, { term: "b", page: null }], pages: [] })).toBe(
      "Fill gaps · 2 ideas",
    );
    expect(actionLabel({ id: "misses", sourceKey: "h1", pages: [8, 9, 10, 12], terms: [] })).toMatch(/^Cards for your misses · pp\. /);
  });

  it("words a set from several sources when it is shown, not when it is stored", () => {
    expect(actionLabel({ id: "flashcards", amount: "standard", sources: ["a", "b"] })).toBe("Flashcards · 2 sources");
    expect(actionLabel({ id: "flashcards", amount: "standard", sources: ["a"] })).toBe("Flashcards");
  });

  it("never puts the instruction in the label", () => {
    const action: AiTurnAction = { id: "fill_gaps", sourceKey: null, ideas: [{ term: "Osmosis", page: 4 }], pages: [7] };
    expect(actionInstruction(action)).toContain("Osmosis (p. 4)");
    expect(actionInstruction(action)).toContain("pages 7");
    expect(actionLabel(action)).not.toContain("Osmosis");
  });

  it("asks per section for questions", () => {
    const action: AiTurnAction = {
      id: "questions",
      sourceKey: "h1",
      sections: [
        { id: "a", title: "Probability", startPage: 8, endPage: 12, count: 4 },
        { id: "b", title: "Spread", startPage: 4, endPage: 4, count: 2 },
      ],
    };
    expect(actionInstruction(action, action.sections[1])).toBe('Write 2 multiple-choice questions on "Spread", pages 4.');
    expect(actionLabel(action)).toBe("Questions · 2 sections");
  });

  it("sends nothing extra for standard flashcards", () => {
    expect(actionInstruction(flashcards)).toBe("");
    expect(actionInstruction({ ...flashcards, amount: "fewer", focus: "organelles" })).toMatch(/essentials.*Focus on: organelles\./);
  });
});

describe("sets and chat", () => {
  const origins = new Map<string, CardOrigin>([
    ["r1", "generate"],
    ["r2", "generate"],
    ["r3", "chat_capture"],
    ["r4", "generate"],
    ["r5", "generate"],
  ]);
  const originOf = (id: string) => origins.get(id);

  it("keeps a set's later rounds with it while the chat moves on", () => {
    const blocks: ThreadBlock[] = [
      { kind: "action", id: "a1", turnId: "t1", action: flashcards, label: "Flashcards" },
      { kind: "result", id: "r-a", rowIds: ["r1"], ownerId: "a1" },
      { kind: "prompt", id: "q1", text: "Why?" },
      { kind: "answer", id: "ans1", text: "Because.", pages: [4], gaps: [] },
      { kind: "result", id: "r-b", rowIds: ["r2"], ownerId: "a1" },
      { kind: "result", id: "r-c", rowIds: ["r3"] },
    ];
    const sets = studioSets(blocks, originOf);
    expect(sets.map((s) => [s.kind, s.rowIds])).toEqual([
      ["chat", ["r3"]],
      ["action", ["r1", "r2"]],
    ]);
    expect(chatItems(blocks).map((c) => c.kind)).toEqual(["question", "answer"]);

    // Stored and read back, the second round still belongs to the action.
    const turns = turnsFromThread(blocks, () => "2026-12-17T00:00:00Z", "now");
    expect(turns[0]).toMatchObject({ role: "user", id: "t1", action: flashcards, rounds: [{ rows: ["r1"] }, { rows: ["r2"] }] });
    let n = 0;
    const restored = threadFromTurns(turns, ["r1", "r2", "r3"], () => `b${n++}`);
    expect(studioSets(restored, originOf).map((s) => s.rowIds)).toEqual([["r3"], ["r1", "r2"]]);
  });

  it("adds a 'more' action's cards to the set it names", () => {
    const blocks: ThreadBlock[] = [
      { kind: "action", id: "a1", turnId: "t1", action: flashcards, label: "Flashcards" },
      { kind: "result", id: "r-a", rowIds: ["r1"], ownerId: "a1" },
      { kind: "action", id: "a2", turnId: "t2", action: { id: "more", of: "t1" }, label: "More cards" },
      { kind: "result", id: "r-b", rowIds: ["r4"], ownerId: "a2" },
    ];
    const sets = studioSets(blocks, originOf);
    expect(sets).toHaveLength(1);
    expect(sets[0].rowIds).toEqual(["r1", "r4"]);
  });

  it("reads a session from before notebooks as sets named by their prompts", () => {
    const turns: AiSessionTurn[] = [
      { role: "user", text: "Make cards on chapter 1", at: "x", rounds: [{ rows: ["r1", "r2"] }] },
      { role: "user", text: "What is variance?", at: "x" },
      { role: "assistant", text: "Spread.", at: "x", pages: [4], gaps: [] },
      { role: "user", text: "Make them shorter", at: "x", rounds: [{ rows: ["r4"], replaces: 0 }] },
    ];
    let n = 0;
    const blocks = threadFromTurns(turns, ["r1", "r2", "r4"], () => `b${n++}`);
    const sets = studioSets(blocks, originOf);
    // The refinement replaced the first round, so its set shows no rows and drops out.
    expect(sets.map((s) => [s.kind, s.prompt, s.rowIds])).toEqual([["prompt", "Make them shorter", ["r4"]]]);
    expect(setLabel(sets[0])).toBe("Make them shorter");
    expect(chatItems(blocks).map((c) => (c.kind === "question" ? c.text : c.kind))).toEqual(["What is variance?", "answer"]);
  });

  it("finds the newest overview", () => {
    const blocks: ThreadBlock[] = [
      { kind: "answer", id: "o1", text: "Old", pages: [], gaps: [], action: { id: "overview" } },
      { kind: "prompt", id: "q", text: "Q" },
      { kind: "answer", id: "a", text: "A", pages: [], gaps: [] },
      { kind: "answer", id: "o2", text: "New", pages: [], gaps: [], action: { id: "overview" } },
    ];
    expect(latestOverview(blocks)?.text).toBe("New");
  });

  it("counts rounds under their owner even after other turns", () => {
    const blocks: ThreadBlock[] = [
      { kind: "action", id: "a1", turnId: "t1", action: flashcards, label: "Flashcards" },
      { kind: "prompt", id: "q1", text: "Q" },
      { kind: "answer", id: "ans1", text: "A", pages: [], gaps: [] },
      { kind: "result", id: "r-a", rowIds: ["r1"], ownerId: "a1" },
    ];
    expect(roundsByTurn(blocks)).toEqual([[{ rows: ["r1"] }], [], []]);
  });
});

describe("a deck as a source", () => {
  it("is filed under its scope and keeps its name whole", () => {
    const source = deckNotebookSource("tag:#bio/cells", "#bio/cells", "2026-12-22T00:00:00.000Z");
    expect(source).toMatchObject({ key: "tag:#bio/cells", kind: "deck", ref: "#bio/cells", ticked: true, selectedIds: [] });
    expect(isDeckSource(source)).toBe(true);
    expect(sourceTitle(source)).toBe("#bio/cells");
  });
});

describe("readLabel", () => {
  it("names the pages and sections an answer read", () => {
    expect(readLabel({ pages: [61, 62, 63, 70], sections: [] })).toBe("Read pp. 61–63, 70");
    expect(readLabel({ pages: [], sections: ["§3 · Methods"] })).toBe("Read §3 · Methods");
    expect(readLabel({ pages: [4], sections: [], cards: [[1, 24], [31, 31]] })).toBe("Read p. 4 · cards 1–24, 31");
  });
});

describe("withoutChat", () => {
  it("drops questions and answers, keeps the overview, Studio turns and every round", () => {
    const blocks = [
      { kind: "answer" as const, id: "ov", text: "Overview", pages: [], gaps: [], action: { id: "overview" as const } },
      { kind: "prompt" as const, id: "q1", text: "Why?" },
      { kind: "answer" as const, id: "a1", text: "Because.", pages: [1], gaps: [] },
      { kind: "result" as const, id: "r1", rowIds: ["row-1"] },
      { kind: "prompt" as const, id: "p2", text: "Make it shorter" },
      { kind: "result" as const, id: "r2", rowIds: ["row-2"] },
    ];
    expect(withoutChat(blocks).map((b) => b.id)).toEqual(["ov", "r1", "p2", "r2"]);
  });
});

describe("Studio beside ticked decks", () => {
  const deck = deckNotebookSource("deck:bio", "Cell biology", "2026-12-22");
  const note = (ref: string) => ({ ...deck, key: ref, kind: "note" as const, ref });

  it("names what it makes cards from, asks for a source when only decks are ticked, and is silent without one", () => {
    expect(studioDeckLine([deck, note("Uni/Lecture 3.md"), note("Lab.md")])).toBe(
      "Studio makes cards from Lecture 3 and Lab. The deck is there for the chat, and its cards aren't made again.",
    );
    expect(studioDeckLine([deck, { ...deck, key: "deck:chem" }, note("Lab.md")])).toContain(
      "The decks are there for the chat, and their cards aren't made again.",
    );
    expect(studioDeckLine([deck])).toContain("Tick one of those");
    expect(studioDeckLine([note("Lab.md")])).toBe("");
  });
});
