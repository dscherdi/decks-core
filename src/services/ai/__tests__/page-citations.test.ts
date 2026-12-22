import { citedCardNumbers, splitPageCitations } from "../page-citations";

describe("splitPageCitations", () => {
  it("finds one page", () => {
    expect(splitPageCitations("by strong subadditivity [p. 10].")).toEqual([
      { text: "by strong subadditivity " },
      { pages: [10] },
      { text: "." },
    ]);
  });

  it("names every page of a list, once each", () => {
    expect(splitPageCitations("[p. 30, p. 31] and [pp. 30; 31, p. 30]")).toEqual([
      { pages: [30, 31] },
      { text: " and " },
      { pages: [30, 31] },
    ]);
  });

  it("takes a range's first page", () => {
    expect(splitPageCitations("see [pp. 9–11]")).toEqual([{ text: "see " }, { pages: [9] }]);
  });

  it("finds cards, alone, in lists and in ranges", () => {
    expect(splitPageCitations("bursts [card 34].")).toEqual([{ text: "bursts " }, { cards: [34] }, { text: "." }]);
    expect(splitPageCitations("[card 3, card 7]")).toEqual([{ cards: [3, 7] }]);
    expect(splitPageCitations("[cards 3, 7 and 9]")).toEqual([{ cards: [3, 7, 9] }]);
    expect(splitPageCitations("[Cards 3–5]")).toEqual([{ cards: [3, 4, 5] }]);
    expect(splitPageCitations("[cards 1, 2, and 5]")).toEqual([{ cards: [1, 2, 5] }]);
    expect(splitPageCitations("[cards 1–200]")).toEqual([{ cards: [1, 200] }]);
  });

  it("parts a bracket that names pages and cards", () => {
    expect(splitPageCitations("[p. 4, card 12]")).toEqual([{ pages: [4] }, { cards: [12] }]);
    expect(citedCardNumbers("a [card 9] b [p. 9] c [card 2, card 9]")).toEqual([9, 2]);
  });

  it("leaves other brackets and text without citations alone", () => {
    expect(splitPageCitations("a [link] and [p. x] and [12]")).toEqual([{ text: "a [link] and [p. x] and [12]" }]);
    expect(splitPageCitations("")).toEqual([]);
  });
});
