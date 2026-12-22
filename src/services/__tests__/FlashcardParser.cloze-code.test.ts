import { FlashcardParser } from "../FlashcardParser";

/**
 * A note that explains the cloze syntax writes it in code — `==like this==` —
 * and the renderer leaves code spans alone. A cloze taken from one could
 * therefore never be masked: the card would show its own answer and could not
 * be answered. The getting-started deck is exactly such a note, so this is the
 * first card a new user sees.
 */
describe("FlashcardParser cloze deletions and inline code", () => {
  const parse = (body: string) =>
    FlashcardParser.parseFlashcardsFromContent(
      ["## Cloze deletions", body].join("\n"),
      2,
      undefined,
      true
    );

  it("does not make a cloze out of markers inside inline code", () => {
    const cards = parse(
      "Use `==highlight==` syntax to create fill-in-the-blank cards."
    );

    expect(cards).toHaveLength(1);
    expect(cards[0].type).toBe("header-paragraph");
    expect(cards[0].clozeOrder).toBeUndefined();
  });

  it("still makes a cloze out of markers in ordinary prose", () => {
    const cards = parse("The capital of France is ==Paris==.");

    expect(cards).toHaveLength(1);
    expect(cards[0].type).toBe("cloze");
  });

  it("numbers the real deletions in order when code sits between them", () => {
    const cards = parse(
      "==Alpha== is written `==like this==` and ==Beta== follows."
    );

    // Two cards, not three: the one in code is skipped, and skipping it must
    // not leave a hole in the numbering.
    expect(cards).toHaveLength(2);
    expect(cards.map((c) => c.clozeOrder)).toEqual([0, 1]);
  });

  it("handles a double-backtick fence around a single backtick", () => {
    const cards = parse("Escape it as ``==a==`` when writing about it.");

    expect(cards).toHaveLength(1);
    expect(cards[0].type).toBe("header-paragraph");
  });
});

describe("FlashcardParser cloze deletions and code blocks", () => {
  const parse = (body: string) =>
    FlashcardParser.parseFlashcardsFromContent(["## When is this true?", "", body].join("\n"), 2, undefined, true);

  it.each([
    ["python", '```python\nif a == b and b == c:\n    print("same")\n```'],
    ["js", "```js\nif (a === b && c === d) {}\n```"],
    ["tilde", "~~~\nif a == b and b == c:\n~~~"],
    ["longer fence", "````md\n```\na == b and b == c\n```\nx == y or y == z\n````"],
    ["quoted", "> ```python\n> a == b and b == c\n> ```"],
    ["list item", "- Step:\n  ```python\n  a == b and b == c\n  ```"],
    ["unclosed", "```python\na == b and b == c"],
  ])("reads a section with a %s code block as a heading card", (_label, body) => {
    const cards = parse(body);

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ type: "header-paragraph", front: "When is this true?", back: body });
  });

  it("numbers the real deletions around a code block without a gap", () => {
    const cards = parse("==One== first.\n\n```python\na == b and b == c\n```\n\nThen ==two== and ==three==.");

    expect(cards.map((c) => [c.type, c.clozeText, c.clozeOrder])).toEqual([
      ["cloze", "One", 0],
      ["cloze", "two", 1],
      ["cloze", "three", 2],
    ]);
  });

  it("still reads deletions after inline code written with three backticks", () => {
    expect(parse("Write ```x``` here.\n```y```\nThe ==answer==.").map((c) => c.clozeText)).toEqual(["answer"]);
  });

  it("still reads deletions in an admonition block, which shows its text as markdown", () => {
    const cards = parse("```ad-note\nThe capital is ==Paris==.\n```");

    expect(cards.map((c) => [c.type, c.clozeText])).toEqual([["cloze", "Paris"]]);
  });

  it("keeps the back of a table row whose question compares in code", () => {
    const note = "## Rows\n\n| Front | Back |\n| --- | --- |\n| `a == b` and `b == c` | same |";
    const cards = FlashcardParser.parseFlashcardsFromContent(note, 2, undefined, true);

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ type: "table", front: "`a == b` and `b == c`", back: "same" });
  });

  it("reads marked text in a code block as cloze cards, comparisons beside it as code", () => {
    const body = "```python\nif a == b and b == c:\n    ==return== ==5==\n```";

    expect(parse(body).map((c) => [c.type, c.clozeText, c.clozeOrder, c.back])).toEqual([
      ["cloze", "return", 0, body],
      ["cloze", "5", 1, body],
    ]);
  });
});
