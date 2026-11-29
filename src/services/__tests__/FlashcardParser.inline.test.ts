import { FlashcardParser, type ParseOptions } from "../FlashcardParser";
import { DEFAULT_INLINE_DELIMITERS } from "../../utils/inline-cards";
import { cardIdForKey, encodeAnchorValue } from "../../utils/anchors";

const inline = { ...DEFAULT_INLINE_DELIMITERS };
const on = (extra: Partial<ParseOptions> = {}): ParseOptions => ({ headerLevels: 2, cloze: true, inline, ...extra });
const parse = (content: string, options: ParseOptions) => FlashcardParser.parseWithLines(content, options);

describe("inline cards: the section rule", () => {
  const note = [
    "## Photosynthesis #biology",
    "Turns light into chemical energy.",
    "",
    "- Where does it happen?::Chloroplasts %%dk:t:0a6000k2x9%%",
    "- Inputs?:::CO2, water, light",
    "Capital of France::==Paris== on the Seine",
  ].join("\n");

  it("gives only the inline cards of a section with any", () => {
    const { cards, lines } = parse(note, on());
    expect(cards.map((c) => [c.type, c.front, c.back, c.bidirectional ?? false])).toEqual([
      ["table", "Where does it happen?", "Chloroplasts", false],
      ["table", "Inputs?", "CO2, water, light", true],
      ["cloze", "Capital of France", "==Paris== on the Seine", false],
    ]);
    expect(cards[2].clozeText).toBe("Paris");
    expect(lines).toEqual([3, 4, 5]);
    expect(cards.every((c) => c.inline)).toBe(true);
  });

  it("parses as today with inline cards off", () => {
    const { cards } = parse(note, { headerLevels: 2, cloze: true });
    expect(cards.map((c) => c.type)).toEqual(["cloze"]);
    expect(cards[0].front).toBe("Photosynthesis");
  });

  it("leaves sections without inline lines as they are", () => {
    const content = "## A\nPlain body\n\n## B\nQ::A\n";
    const { cards } = parse(content, on());
    expect(cards.map((c) => [c.type, c.front])).toEqual([
      ["header-paragraph", "A"],
      ["table", "Q"],
    ]);
  });

  it("only reads sections at the profile's levels", () => {
    const content = "# Top\nQ1::A1\n\n## Card\nQ2::A2\n\n### Deeper\nQ3::A3\n";
    expect(parse(content, on()).cards.map((c) => c.front)).toEqual(["Q2"]);
  });

  it("puts the section's heading in the breadcrumb, tags stripped", () => {
    const content = "# Biology #science\n## Cells #cell\n- Q::A #line\n";
    const [card] = parse(content, on()).cards;
    expect(card.breadcrumb).toBe("Biology > Cells");
    expect(card.tags.sort()).toEqual(["cell", "line", "science"]);
  });

  it("keeps a table's row cards in a section with inline lines", () => {
    const content = "## T\n| Front | Back |\n| --- | --- |\n| r1 | b1 |\n\nQ::A\n";
    const { cards } = parse(content, on());
    expect(cards.map((c) => [c.front, c.inline ?? false])).toEqual([
      ["r1", false],
      ["Q", true],
    ]);
  });

  it("ignores inline lines in code, display math, comments and callouts", () => {
    const content = "## S\n```\nQ1::A1\n```\n$$\nQ2::A2\n$$\n%%\nQ3::A3\n%%\n> [!note]\n> Q4::A4\nBody\n";
    const { cards } = parse(content, on());
    expect(cards).toHaveLength(1);
    expect(cards[0].type).toBe("header-paragraph");
  });

  it("makes a front-only cloze from deletions in the question", () => {
    const { cards } = parse("## S\nThe ==mitochondria== is the::powerhouse\n", on());
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ type: "cloze", front: "The ==mitochondria== is the", back: "", clozeText: "mitochondria" });
  });

  it("never reverses a cloze, and leaves highlights literal with cloze off", () => {
    expect(parse("## S\nQ:::==A==\n", on()).cards[0]).toMatchObject({ type: "cloze" });
    expect(parse("## S\nQ:::==A==\n", on()).cards[0].bidirectional).toBeUndefined();
    expect(parse("## S\nQ:::==A==\n", on({ cloze: false })).cards[0]).toMatchObject({
      type: "table",
      back: "==A==",
      bidirectional: true,
    });
  });

  it("reads the line's t token into the card's key", () => {
    const value = encodeAnchorValue("b", ["card_abc", "rcard_def"])!;
    const [card] = parse(`## S\nQ:::A %%dk:t:${value}%%\n`, on()).cards;
    expect(card.anchorKey).toBe(`t:${value}`);
    expect(cardIdForKey(card.anchorKey!)).toBe("card_abc");
    const packed = encodeAnchorValue("p", ["ccard_one", "ccard_two"])!;
    const clozes = parse(`## S\nQ::==a== and ==b== %%dk:t:${packed}%%\n`, on()).cards;
    expect(clozes.map((c) => cardIdForKey(c.anchorKey!))).toEqual(["ccard_one", "ccard_two"]);
  });

  it("stops a section on exam profiles from becoming a question", () => {
    const content = "## Q\n- [ ] wrong\n- [x] right\nWhat?::This\n";
    const { cards } = parse(content, on({ exam: true }));
    expect(cards.map((c) => [c.type, c.front])).toEqual([["table", "What?"]]);
  });

  it("returns each card's own line, in note order", () => {
    const content = "## A\nQ1::A1\nprose\nQ2::A2\n## B\nQ3::==x== ==y==\n";
    const { cards, lines } = parse(content, on());
    expect(cards.map((c) => c.front)).toEqual(["Q1", "Q2", "Q3", "Q3"]);
    expect(lines).toEqual([1, 3, 5, 5]);
  });
});

describe("inline cards: title mode", () => {
  it("replaces the note card, with the headings above each card as breadcrumb", () => {
    const content = "---\ntags: [decks]\n---\nTop::Level\n# H1 #t1\n## H2\n- Q::A\n";
    const { cards, lines } = parse(content, on({ headerLevels: 0, fileTitle: "Note" }));
    expect(cards.map((c) => [c.front, c.breadcrumb])).toEqual([
      ["Top", ""],
      ["Q", "H1 > H2"],
    ]);
    expect(cards[1].tags).toEqual(["t1"]);
    expect(lines).toEqual([3, 6]);
  });

  it("keeps the note card when no line is an inline card", () => {
    const { cards } = parse("Just prose\n", on({ headerLevels: 0, fileTitle: "Note" }));
    expect(cards.map((c) => c.front)).toEqual(["Note"]);
  });
});

describe("inline cards: counts", () => {
  it("reports each section that gives inline cards", () => {
    const content = "## A\nQ1::A1\n\n## B\nPlain\n\n## C\nQ2:::A2\nQ3::A3\n";
    const stats = FlashcardParser.inlineSections(content, on());
    expect(stats.map((s) => [s.headingLine, s.lines])).toEqual([
      [0, [1]],
      [6, [7, 8]],
    ]);
  });
});

describe("section decks", () => {
  const scoped = (extra: Partial<ParseOptions> = {}): ParseOptions => ({ headerLevels: 2, baseTag: "#decks", ...extra });

  it("limits the deck to the tagged heading's section", () => {
    const content = "## Out\nnot a card\n# Bio #decks\n## In\nbody\n# Other\n## Also out\nbody\n";
    expect(parse(content, scoped()).cards.map((c) => [c.front, c.breadcrumb])).toEqual([["In", "Bio"]]);
  });

  it("applies even when the frontmatter also carries the deck tag", () => {
    const content = "---\ntags: [decks]\n---\n## A\na\n# Part #decks\n## B\nb\n";
    expect(parse(content, scoped()).cards.map((c) => c.front)).toEqual(["B"]);
  });

  it("merges several and nested deck headings", () => {
    const content = "## A #decks\na\n## B\nb\n## C #decks/x\nc\n";
    expect(parse(content, scoped()).cards.map((c) => c.front)).toEqual(["A", "C"]);
  });

  it("does not read a tagged heading inside a fence", () => {
    const content = "## A\na\n```\n## B #decks\n```\n";
    expect(parse(content, scoped()).cards.map((c) => c.front)).toEqual(["A"]);
  });

  it("makes a deck heading at a parsed level the only card, body up to its first subheading", () => {
    const content = "## Deck #decks\nanswer\n### Sub\nsub body\n## Next\nx\n";
    const options = scoped({ headerLevels: [2, 3] });
    expect(parse(content, options).cards.map((c) => [c.front, c.back])).toEqual([["Deck", "answer"]]);
  });

  it("makes a deck heading deeper than every parsed level a card", () => {
    const content = "## A\na\n#### Deep #decks\ndeep answer\n";
    expect(parse(content, scoped()).cards.map((c) => [c.front, c.breadcrumb])).toEqual([["Deep", "A"]]);
  });

  it("never skips a deck heading as a title", () => {
    const content = "# My flashcards #flashcards\nbody\n";
    const cards = parse(content, { headerLevels: 1, baseTag: "#flashcards" }).cards;
    expect(cards.map((c) => c.front)).toEqual(["My flashcards"]);
    expect(parse(content, { headerLevels: 1 }).cards).toHaveLength(0);
  });

  it("keeps the title card's front and limits its back in title mode", () => {
    const content = "intro\n## Part #decks\nkept\n## Rest\ndropped\n";
    const [card] = parse(content, scoped({ headerLevels: 0, fileTitle: "Note" })).cards;
    expect(card.front).toBe("Note");
    expect(card.back).toBe("## Part #decks\nkept");
  });

  it("parses occlusion blocks only inside the scope, with breadcrumbs unchanged", () => {
    const block = (id: string) =>
      ["```decks-occlusion", "image: a.png", "masks:", `  - id: ${id}`, "    x: 0", "    y: 0", "    w: 0.1", "    h: 0.1", "```"].join("\n");
    const content = `# Root\n## Out\n${block("m1")}\n## In #decks\n${block("m2")}\n`;
    const unscoped = parse(content, { headerLevels: 2 }).cards.filter((c) => c.type === "image-occlusion-v2");
    const inScope = parse(content, scoped()).cards.filter((c) => c.type === "image-occlusion-v2");
    expect(inScope.map((c) => c.maskId)).toEqual(["m2"]);
    expect(inScope[0].breadcrumb).toBe(unscoped.find((c) => c.maskId === "m2")!.breadcrumb);
  });

  it("parses inline cards inside the scope", () => {
    const content = "## Out\nQ0::A0\n## In #decks\nQ1::A1\n";
    expect(parse(content, scoped({ inline })).cards.map((c) => c.front)).toEqual(["Q1"]);
  });

  it("changes nothing without a deck heading or a base tag", () => {
    const content = "## A\na\n## B #decks\nb\n";
    expect(parse(content, { headerLevels: 2 }).cards.map((c) => c.front)).toEqual(["A", "B"]);
    expect(parse("## A\na\n", scoped()).cards.map((c) => c.front)).toEqual(["A"]);
  });
});
