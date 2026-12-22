import { allCardTags, cardTagState, cardTagsMatch, countCardTags, normalizeCardTag, planCardTagEdits, undoCardTagEdits } from "../card-tags";

describe("normalizeCardTag", () => {
  it.each([
    ["#Exam", "exam"],
    ["hard cards", "hard-cards"],
    [" bio/cells ", "bio/cells"],
    ["Prüfung", "prüfung"],
    ["2026", null],
    ["a,b", null],
    ["", null],
    ["bio/", null],
  ])("reads %j as %j", (typed, tag) => {
    expect(normalizeCardTag(typed)).toBe(tag);
  });
});

it("lists a tag once when the note and the card both have it", () => {
  expect(allCardTags({ tags: ["bio", "exam"], ownTags: ["exam", "hard"] })).toEqual(["bio", "exam", "hard"]);
});

describe("tagging several cards", () => {
  const cards = [
    { id: "a", tags: ["bio"], ownTags: ["exam"] },
    { id: "b", tags: ["exam"] },
    { id: "c", tags: [] },
  ];

  it("counts tags put on cards apart from the notes' own", () => {
    expect(countCardTags(cards)).toEqual({ own: [{ tag: "exam", count: 2 }], note: [{ tag: "bio", count: 1 }] });
    expect(cardTagState(cards, "exam")).toEqual({ on: 2, fixed: 1 });
  });

  it("writes only to cards that need it, and can take that back", () => {
    const edits = planCardTagEdits(cards, { add: ["exam"], remove: ["bio"] });
    expect(edits).toEqual([{ cardIds: ["c"], change: { add: ["exam"] } }]);
    expect(undoCardTagEdits(edits)[0].change.remove).toEqual(["exam"]);
    expect(planCardTagEdits(cards, { remove: ["exam"] })[0].cardIds).toEqual(["a"]);
  });

  it("finds a card by either kind of tag", () => {
    expect(cards.filter((card) => cardTagsMatch(card, "#exa")).map((card) => card.id)).toEqual(["a", "b"]);
    expect(cardTagsMatch(cards[0], "#")).toBe(false);
  });
});
