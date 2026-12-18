import { occlusionFromEmbed } from "../OcclusionFromEmbed";
import { FlashcardParser } from "../../FlashcardParser";

const opts = (line: number, cardLevels: number[] = [2]) => ({
  line,
  embed: "![[media/cell.svg]]",
  image: "[[media/cell.svg]]",
  title: "cell",
  cardLevels,
});

const BLOCK = ["```decks-occlusion", "image: '[[media/cell.svg]]'", "version: 2", "masks: []", "```"];

describe("occlusionFromEmbed", () => {
  it("puts the block in the embed's place under a card heading", () => {
    const text = "# Cells\n\n## Animal cell\n\n![[media/cell.svg]]\n\nMore text.\n";
    const out = occlusionFromEmbed(text, opts(4))!;
    expect(out.text).toBe(["# Cells", "", "## Animal cell", "", ...BLOCK, "", "More text.", ""].join("\n"));
    expect(out.text.split("\n")[out.blockLine]).toBe(BLOCK[0]);
    expect(out.text.split("\n")[out.blockEndLine]).toBe("```");
  });

  it("adds the card heading after the section's text, so that text does not become a card", () => {
    const text = "---\ntags: [decks]\n---\n# Biology\n\nIntro.\n\n![[media/cell.svg]]\n\nMore text.\n\n# Next\n";
    const out = occlusionFromEmbed(text, opts(7))!;
    expect(out.text).toBe(
      ["---", "tags: [decks]", "---", "# Biology", "", "Intro.", "", "More text.", "", "## cell", "", ...BLOCK, "", "# Next", ""].join("\n")
    );
    expect(out.text.split("\n")[out.blockLine]).toBe(BLOCK[0]);
    const withMask = out.text.replace("masks: []", "masks:\n  - id: m1\n    x: 1\n    y: 1\n    w: 5\n    h: 5\n    answer: Nucleus");
    const cards = FlashcardParser.parseFlashcardsFromContent(withMask, 2);
    expect(cards.map((c) => c.type)).toEqual(["image-occlusion-v2"]);
  });

  it("ends the section at a heading of any level, not at one inside a code fence or frontmatter", () => {
    const text = "---\n# not a heading\n---\n![[media/cell.svg]]\nText.\n```\n# code\n```\n### Sub\nBody";
    const out = occlusionFromEmbed(text, opts(3))!;
    expect(out.text).toBe(
      ["---", "# not a heading", "---", "Text.", "```", "# code", "```", "", "## cell", "", ...BLOCK, "", "### Sub", "Body"].join("\n")
    );
  });

  it("keeps other text on the embed's line, and adds nothing in title mode", () => {
    const text = "# Biology\n\nSee ![[media/cell.svg]] here";
    expect(occlusionFromEmbed(text, opts(2, [0]))!.text).toBe(["# Biology", "", "See  here", ...BLOCK].join("\n"));
    expect(occlusionFromEmbed(text, opts(2))!.text).toBe(["# Biology", "", "See  here", "", "## cell", "", ...BLOCK].join("\n"));
  });

  it("accepts any of the deck's card levels and returns null when the embed is not on the line", () => {
    const text = "## A\n\n### B\n\n![[media/cell.svg]]";
    expect(occlusionFromEmbed(text, opts(4, [2, 3]))!.text).not.toContain("## cell");
    expect(occlusionFromEmbed(text, opts(2))).toBeNull();
  });
});
