import type { Flashcard } from "../../database/types";
import {
  findBreadcrumbSection,
  findFlashcardLine,
  findFlashcardSegment,
  findHeadingBlock,
} from "../source-navigator";

const card = (
  type: Flashcard["type"],
  front: string,
  breadcrumb = "",
  clozeOrder: number | null = null
): Pick<Flashcard, "type" | "front" | "breadcrumb" | "clozeOrder"> => ({ type, front, breadcrumb, clozeOrder });

describe("headings and table rows inside fenced code", () => {
  const restart = [
    "## Restart nginx",
    "Run this:",
    "```bash",
    "# check the config first",
    "nginx -t",
    "```",
    "Then look at the log.",
    "",
    "## Next card",
    "Back",
  ];

  it("keeps a card's block whole", () => {
    expect(findFlashcardSegment(restart, card("header-paragraph", "Restart nginx"))).toEqual({ start: 0, end: 8 });
    expect(findHeadingBlock(restart, 0)).toEqual({ start: 0, end: 8 });
  });

  it.each([
    ["tildes", ["~~~", "# a", "~~~"]],
    ["an indented fence", ["- item", "  ```", "# a", "  ```"]],
    ["headings of the card's own level", ["```md", "## a", "```"]],
  ])("handles %s", (_name, code) => {
    const lines = ["## Q", ...code, "end", "## Next", "Back"];
    expect(findFlashcardSegment(lines, card("header-paragraph", "Q"))).toEqual({ start: 0, end: code.length + 2 });
  });

  it("runs an unclosed fence to the end of the note, as the parser does", () => {
    const lines = ["## Q", "```", "# a", "## Next", "Back"];
    expect(findFlashcardSegment(lines, card("header-paragraph", "Q"))).toEqual({ start: 0, end: 5 });
  });

  it("doesn't end a breadcrumb's section at a comment in code", () => {
    const lines = ["# Shell", "```bash", "# Basics", "```", "## Basics", "Text", "# Other"];
    expect(findBreadcrumbSection(lines, "Shell")).toEqual({ start: 1, end: 6 });
    expect(findBreadcrumbSection(lines, "Shell > Basics")).toEqual({ start: 5, end: 6 });
  });

  it("finds the card and not a line of code with the same text", () => {
    const heading = ["```md", "## Q", "```", "## Q", "Back"];
    expect(findFlashcardLine(heading, card("header-paragraph", "Q"))).toBe(3);
    const table = ["## T", "```md", "| Q | A |", "```", "## U", "| Front | Back |", "|---|---|", "| Q | A |"];
    expect(findFlashcardLine(table, card("table", "Q"))).toBe(7);
  });

  it("finds an occlusion item below a code block", () => {
    const lines = ["## Heart", "```", "# note", "```", "![[heart.png]]", "1. ==Aorta==", "## Next"];
    expect(findFlashcardSegment(lines, card("image-occlusion", "![[heart.png]]", "Heart", 0))).toEqual({
      start: 5,
      end: 6,
    });
  });

  it("has no block for a line of code or prose", () => {
    expect(findHeadingBlock(restart, 3)).toBeNull();
    expect(findHeadingBlock(restart, 1)).toBeNull();
  });
});
