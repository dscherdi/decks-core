import { FlashcardParser } from "../../services/FlashcardParser";
import { CanvasFlashcardExtractor } from "../../services/CanvasFlashcardExtractor";
import { parseOptionsFor } from "../../database/profile-parsing";
import { isValidReverseTag, reverseTagFrom, underReverseHeading } from "../reverse-tag";

const note = [
  "---",
  "tags: [decks]",
  "---",
  "# Chapter",
  "## Plain",
  "one",
  "## Words #Reverse #verbs",
  "two",
  "### Deeper",
  "three",
  "### Table",
  "| Front | Back |",
  "| --- | --- |",
  "| a | b |",
  "## After",
  "four",
].join("\n");

const twoWay = (text: string, options: Partial<Parameters<typeof FlashcardParser.parseWithLines>[1] & object> = {}) =>
  FlashcardParser.parseFlashcardsFromContent(text, { headerLevels: [2, 3], reverseTag: "reverse", ...options })
    .filter((card) => card.bidirectional)
    .map((card) => card.front);

describe("reverse tag", () => {
  it("marks the heading's card and those under its subheadings, and stops at the next section", () => {
    expect(twoWay(note)).toEqual(["Words", "Deeper", "a"]);
  });

  it("reaches cards under an untagged level that makes no card itself", () => {
    expect(twoWay("# All #reverse\n## A\nx\n## B\ny\n# Other\n## C\nz")).toEqual(["A", "B"]);
  });

  it("leaves the card's tags, and stays an ordinary tag when off", () => {
    const words = (reverseTag?: string) =>
      FlashcardParser.parseFlashcardsFromContent(note, { headerLevels: 2, reverseTag })[1];
    expect(words("reverse").tags).toEqual(["verbs"]);
    expect(words().tags).toEqual(["reverse", "verbs"]);
    expect(words().bidirectional).toBeUndefined();
  });

  it("does not match a longer or nested tag", () => {
    expect(twoWay("## A #reversed\nx\n## B #reverse/no\ny")).toEqual([]);
  });

  it("marks inline lines and canvas nodes", () => {
    const inline = { oneWay: "::", twoWay: ":::" };
    expect(twoWay("## Words #reverse\nq::a", { inline })).toEqual(["q"]);
    const canvas = JSON.stringify({ nodes: [{ id: "n", type: "text", text: "## A #reverse\nx" }], edges: [] });
    expect(CanvasFlashcardExtractor.extract(canvas, { headerLevels: 2, reverseTag: "reverse" })[0].bidirectional).toBe(true);
  });

  it("reads the setting: absent is the default, empty and unusable tags turn it off", () => {
    expect(reverseTagFrom(undefined)).toBe("reverse");
    expect(reverseTagFrom({ reverseTag: "#Umkehr" })).toBe("umkehr");
    expect(reverseTagFrom({ reverseTag: "" })).toBeUndefined();
    expect(reverseTagFrom({ reverseTag: "#decks/both", deckTag: "#decks" })).toBeUndefined();
    expect(isValidReverseTag("two words")).toBe(false);
    expect(isValidReverseTag("123")).toBe(false);
    const profile = { headerLevel: 2, clozeEnabled: false, examEnabled: false };
    expect(parseOptionsFor(profile, { reverseTag: "#both", deckTag: "#decks" }).reverseTag).toBe("both");
  });

  it("finds the tag on any parent heading of a line", () => {
    const lines = note.split("\n");
    const at = (text: string) => underReverseHeading(lines, lines.indexOf(text), "reverse");
    expect([at("one"), at("two"), at("| a | b |"), at("four")]).toEqual([false, true, true, false]);
  });
});
