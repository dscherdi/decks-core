import { splitPageCitations } from "../page-citations";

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

  it("leaves other brackets and text without citations alone", () => {
    expect(splitPageCitations("a [link] and [p. x] and [12]")).toEqual([{ text: "a [link] and [p. x] and [12]" }]);
    expect(splitPageCitations("")).toEqual([]);
  });
});
