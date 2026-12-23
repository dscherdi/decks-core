import {
  ALL_SCOPE,
  buildScopeTree,
  deckNamesOf,
  findScope,
  keepScopeDecks,
  rememberScope,
  scopeDeckIds,
  scopeDisplayName,
  scopeLocation,
  scopeOfTreeNode,
  scopePickerGroups,
  scopePickerPath,
  scopeSelection,
  scopeSize,
  searchScopes,
  type ScopeNode,
  type ScopeTreeInput,
} from "../stats-scope";
import { directoryDeckPath } from "../../services/directory/ids";
import type { CustomDeckGroup, Deck } from "../../database/types";

type DeckRow = Pick<Deck, "id" | "name" | "filepath" | "tag" | "fileTags">;

function deck(id: string, filepath: string, tag: string, fileTags?: string[]): DeckRow {
  const name = filepath.slice(filepath.lastIndexOf("/") + 1).replace(/\.md$/, "");
  return { id, name, filepath, tag, fileTags };
}

const DECKS: DeckRow[] = [
  deck("alphabet", "Inbox/Das Griechische Alphabet.md", "#decks/math", ["#decks/math"]),
  deck("stetig", "Inbox/Stetigkeit.md", "#decks/math/calculus", ["#Math/Analysis"]),
  deck("reelle", "Inbox/Die Reellen Zahlen.md", "#decks/math/calculus", ["#analysis-glossar"]),
  deck("verbs", "Flashcards/German/2000 German verbs.md", "#decks/german"),
  deck("guitar", "Guitar.md", "#decks", ["#music"]),
  { id: "vocab-a1", name: "Vocabulary", filepath: directoryDeckPath("decksmd/german-a1", "vocabulary"), tag: "#directory/decksmd/german-a1/vocabulary" },
  { id: "vocab-a2", name: "Vocabulary", filepath: directoryDeckPath("decksmd/german-a2", "vocabulary"), tag: "#directory/decksmd/german-a2/vocabulary" },
];

const COUNTS = new Map([
  ["alphabet", 24],
  ["stetig", 118],
  ["reelle", 179],
  ["verbs", 2018],
  ["guitar", 78],
  ["vocab-a1", 2276],
  ["vocab-a2", 1926],
]);

function build(over: Partial<ScopeTreeInput> = {}): ScopeNode {
  return buildScopeTree({
    decks: DECKS,
    cardCounts: COUNTS,
    tagScope: { baseTag: "#decks", ignore: [] },
    directoryTitles: new Map([
      ["decksmd/german-a1", "German A1"],
      ["decksmd/german-a2", "German A2"],
    ]),
    ...over,
  });
}

const sorted = (ids: string[]): string[] => [...ids].sort();

describe("buildScopeTree", () => {
  it("covers every deck at the root, with sections in Files, Tags, Directory order", () => {
    const root = build();
    expect(root.scope).toBe(ALL_SCOPE);
    expect(root.deckIds).toHaveLength(DECKS.length);
    expect(root.cards).toBe([...COUNTS.values()].reduce((a, b) => a + b, 0));
    expect(root.children.map((c) => c.scope)).toEqual(["section:files", "section:tags", "section:directory"]);
  });

  it("puts a tag's sub-tags and frontmatter-tagged decks under it", () => {
    const root = build();
    expect(sorted(scopeDeckIds(root, "tag:#decks/math"))).toEqual(["alphabet", "reelle", "stetig"]);
    expect(sorted(scopeDeckIds(root, "tag:#decks/math/calculus"))).toEqual(["reelle", "stetig"]);
    expect(scopeDeckIds(root, "tag:#music")).toEqual(["guitar"]);
    expect(scopeDeckIds(root, "tag:#math")).toEqual(["stetig"]);
    expect(scopeDeckIds(root, "tag:#analysis-glossar")).toEqual(["reelle"]);
    expect(findScope(root, "tag:#decks/math")?.cards).toBe(24 + 118 + 179);
  });

  it("keeps directory decks out of the tag tree", () => {
    const root = build();
    const tags = findScope(root, "section:tags");
    expect(tags?.deckIds).not.toContain("vocab-a1");
    expect(findScope(root, "tag:#directory")).toBeNull();
  });

  it("nests files by folder and directory decks by package", () => {
    const root = build();
    expect(scopeDeckIds(root, "folder:Flashcards")).toEqual(["verbs"]);
    expect(scopeDeckIds(root, "folder:Flashcards/German")).toEqual(["verbs"]);
    expect(scopeDeckIds(root, "pkg:decksmd/german-a2")).toEqual(["vocab-a2"]);
    expect(findScope(root, "pkg:decksmd/german-a1")?.name).toBe("German A1");
  });

  it("lists branches before decks, each in natural order", () => {
    const math = findScope(build(), "tag:#decks/math");
    expect(math?.children.map((c) => c.name)).toEqual(["calculus", "Das Griechische Alphabet"]);
    const files = findScope(build(), "section:files");
    expect(files?.children.map((c) => c.name)).toEqual(["Flashcards", "Inbox", "Guitar"]);
  });

  it("omits sections without decks", () => {
    const root = build({ decks: DECKS.filter((d) => !d.filepath.startsWith("decks-directory:")) });
    expect(root.children.map((c) => c.scope)).toEqual(["section:files", "section:tags"]);
  });

  it("drops ignored frontmatter tags", () => {
    const root = build({ tagScope: { baseTag: "#decks", ignore: ["music"] } });
    expect(findScope(root, "tag:#music")).toBeNull();
  });
});

describe("scope lookups", () => {
  it("falls back to every deck for a scope that no longer exists", () => {
    const root = build();
    expect(scopeDeckIds(root, "deck:gone")).toHaveLength(DECKS.length);
    expect(scopeDeckIds(root, "tag:")).toHaveLength(DECKS.length);
  });

  it("names a tag by its full path and places a deck by its folder", () => {
    const root = build();
    expect(scopeDisplayName(findScope(root, "tag:#decks/math/calculus")!)).toBe("#decks/math/calculus");
    expect(scopeLocation(root, "deck:stetig")).toBe("Files › Inbox");
    expect(scopeLocation(root, "deck:vocab-a1")).toBe("Decks library › German A1");
    expect(scopeLocation(root, "tag:#decks/math/calculus")).toBe("Tags");
    expect(scopeLocation(root, "folder:Flashcards/German")).toBe("Files › Flashcards");
    expect(scopeLocation(root, "section:tags")).toBe("");
  });

  it("finds same-named decks once each, tags before decks", () => {
    const root = build();
    expect(searchScopes(root, "vocab").map((n) => n.scope)).toEqual(["deck:vocab-a1", "deck:vocab-a2"]);
    expect(searchScopes(root, "math").map((n) => n.scope)).toEqual(["tag:#decks/math", "tag:#math", "tag:#decks/math/calculus", "tag:#math/analysis"]);
    expect(searchScopes(root, "  ")).toEqual([]);
  });

  it("names every deck once", () => {
    const names = deckNamesOf(build());
    expect(names.size).toBe(DECKS.length);
    expect(names.get("vocab-a2")).toBe("Vocabulary");
  });

  it("keeps the three latest picks, newest first, without All decks", () => {
    let recent: string[] = [];
    for (const scope of ["deck:a", "tag:#b", ALL_SCOPE, "deck:c", "tag:#b", "deck:d"]) recent = rememberScope(recent, scope);
    expect(recent).toEqual(["deck:d", "tag:#b", "deck:c"]);
  });
});

describe("scopeOfTreeNode", () => {
  it("maps Decks panel rows to statistics scopes", () => {
    expect(scopeOfTreeNode({ id: "sec:files", kind: "section", section: "files" })).toBe("section:files");
    expect(scopeOfTreeNode({ id: "sec:custom", kind: "section", section: "custom" })).toBeNull();
    expect(scopeOfTreeNode({ id: "dir:Inbox/Sub", kind: "folder" })).toBe("folder:Inbox/Sub");
    expect(scopeOfTreeNode({ id: "tag:decks/math", kind: "folder" })).toBe("tag:#decks/math");
    expect(scopeOfTreeNode({ id: "pkg:decksmd/german-a1", kind: "folder" })).toBe("pkg:decksmd/german-a1");
    expect(scopeOfTreeNode({ id: "cdeck_1", kind: "leaf" })).toBeNull();
    expect(scopeOfTreeNode({ id: "sec:custom", kind: "section", section: "custom" })).toBeNull();
  });
});

describe("keepScopeDecks", () => {
  it("leaves out other decks, what only held them, and custom decks", () => {
    const root = keepScopeDecks(build({ customDecks: [{ id: "c", name: "Mine", cards: 9 }] }), (id) => ["stetig", "vocab-a2"].includes(id));
    expect(sorted(root.deckIds)).toEqual(["stetig", "vocab-a2"]);
    expect(root.cards).toBe(118 + 1926);
    expect(root.children.map((child) => child.scope)).toEqual(["section:files", "section:tags", "section:directory"]);
    expect(findScope(root, "folder:Inbox")).toMatchObject({ deckIds: ["stetig"], cards: 118 });
    // A deck under several tags counts once in each.
    expect(findScope(root, "tag:#decks/math")).toMatchObject({ deckIds: ["stetig"], cards: 118 });
    expect(findScope(root, "pkg:decksmd/german-a1")).toBeNull();
    expect(findScope(root, "folder:Flashcards")).toBeNull();
  });
});

describe("scopePickerGroups", () => {
  it("starts with recent picks, then All decks and the sections", () => {
    const root = build();
    const groups = scopePickerGroups(root, { path: [], query: "", recent: ["deck:stetig", "deck:gone", ALL_SCOPE] });
    expect(groups.map((g) => g.key)).toEqual(["recent", "choose"]);
    expect(groups[0].rows.map((r) => [r.node.scope, r.location])).toEqual([["deck:stetig", "Files › Inbox"]]);
    expect(groups[1].rows.map((r) => [r.node.scope, r.opens])).toEqual([
      [ALL_SCOPE, false],
      ["section:files", true],
      ["section:tags", true],
      ["section:directory", true],
    ]);
  });

  it("shows one level with its everything row first", () => {
    const groups = scopePickerGroups(build(), { path: ["section:tags", "tag:#decks", "tag:#decks/math"], query: "", recent: [] });
    expect(groups[0].rows[0]).toMatchObject({ label: "everything", opens: false });
    expect(groups[0].rows[0].node.scope).toBe("tag:#decks/math");
    expect(groups[1].rows.map((r) => [r.node.name, r.opens])).toEqual([
      ["calculus", true],
      ["Das Griechische Alphabet", false],
    ]);
  });

  it("leaves out all decks and whole sections when one part is picked", () => {
    const root = build();
    const first = scopePickerGroups(root, { path: [], query: "", recent: ["section:files", "deck:stetig"], parts: true });
    expect(first[0].rows.map((r) => r.node.scope)).toEqual(["deck:stetig"]);
    expect(first[1].rows.map((r) => r.node.scope)).toEqual(["section:files", "section:tags", "section:directory"]);
    expect(scopePickerGroups(root, { path: ["section:tags"], query: "", recent: [], parts: true }).map((g) => g.key)).toEqual(["inside"]);
    const tag = scopePickerGroups(root, { path: ["section:tags", "tag:#decks"], query: "", recent: [], parts: true });
    expect(tag.map((g) => g.key)).toEqual(["everything", "inside"]);
  });

  it("lists matches with their place while searching", () => {
    const groups = scopePickerGroups(build(), { path: ["section:tags"], query: "vocab", recent: [] });
    expect(groups).toHaveLength(1);
    expect(groups[0].rows.map((r) => r.location)).toEqual(["Decks library › German A1", "Decks library › German A2"]);
  });

  it("opens beside the current pick", () => {
    const root = build();
    expect(scopePickerPath(root, "tag:#decks/math/calculus")).toEqual(["section:tags", "tag:#decks", "tag:#decks/math"]);
    expect(scopePickerPath(root, ALL_SCOPE)).toEqual([]);
    expect(scopePickerPath(root, "deck:gone")).toEqual([]);
  });
});

describe("custom decks in the scope tree", () => {
  const withCustom = () => build({ customDecks: [{ id: "c1", name: "Weak verbs", cards: 12 }] });

  it("lists them in their own section, before Decks library", () => {
    const root = withCustom();
    expect(root.children.map((c) => c.scope)).toEqual(["section:files", "section:tags", "section:custom", "section:directory"]);
    expect(findScope(root, "custom:c1")).toMatchObject({ kind: "custom", name: "Weak verbs", cards: 12, deckIds: [] });
    expect(root.deckIds).toHaveLength(DECKS.length);
  });

  it("reads a custom deck by its cards and every other scope by its decks", () => {
    const root = withCustom();
    expect(scopeSelection(root, "custom:c1")).toEqual({ customDeckId: "c1" });
    expect(scopeSelection(root, "folder:Flashcards")).toEqual(["verbs"]);
    expect(scopeSize(findScope(root, "custom:c1")!)).toEqual({ unit: "cards", count: 12 });
    expect(scopeSize(findScope(root, "section:custom")!)).toEqual({ unit: "decks", count: 1 });
  });

  it("offers the section's decks without an everything row", () => {
    const groups = scopePickerGroups(withCustom(), { path: ["section:custom"], query: "", recent: [] });
    expect(groups.map((g) => g.key)).toEqual(["inside"]);
    expect(groups[0].rows.map((r) => [r.node.scope, r.opens])).toEqual([["custom:c1", false]]);
  });

  it("maps a custom deck row to its scope", () => {
    const customDeck: CustomDeckGroup = {
      type: "custom",
      id: "c1",
      name: "Weak verbs",
      deckType: "manual",
      filterDefinition: null,
      flashcardIds: [],
      lastReviewed: null,
      created: "",
      modified: "",
    };
    expect(scopeOfTreeNode({ id: "c1", kind: "leaf", customDeck })).toBe("custom:c1");
  });
});
