import { FlashcardParser } from "../../FlashcardParser";
import { pageMarker } from "../../pdf/pdf";
import { GenerationStreamParser, parseGeneratedCards, serializeCards } from "../card-markdown";
import type { GeneratedCard, GenerationForm } from "../generation-prompt";
import { buildMcqMarkdown, checkGeneratedMcq } from "../mcq";
import { COVERED_MARKER, generationFormat } from "../prompts";

const card = (front: string, back: string, notes = "", page?: number): GeneratedCard => ({ front, back, notes, page });
const md = (...lines: string[]): string => lines.join("\n");

const SCENARIO = md(
  "## A clinic's waiting times",
  "",
  "Nine patients wait 4, 6, 7, 7, 9, 12, 15, 18 and 52 minutes.",
  "",
  "%%p. 12%%",
  "",
  "### Which number is the typical wait?",
  "- [ ] The mean",
  "- [x] The median",
  "",
  "%%The one long wait pulls the mean up.%%",
  "",
  "### Which measure uses every value?",
  "- [x] The mean",
  "- [ ] The median",
  "",
  "%%Only the mean adds them all.%%",
);

describe("reading a reply", () => {
  it("reads the heading, the answer, the notes and the page", () => {
    const text = md("## Q1", "", "A1", "", "more", "", "---", "", "n1", "", "%%p. 70%%", "", "## Q2", "A2");
    expect(parseGeneratedCards(text)).toEqual([card("Q1", "A1\n\nmore", "n1", 70), card("Q2", "A2")]);
  });

  it("finds the page wherever the model put it, and only there", () => {
    expect(parseGeneratedCards("## Q\n\nA\n\n---\n\n%%p. 3%%")).toEqual([card("Q", "A", "", 3)]);
    expect(parseGeneratedCards("## Q\n\nA\n\n---\n\nnote\n\np. 4")).toEqual([card("Q", "A", "note", 4)]);
    expect(parseGeneratedCards("## Q\n\nA\n\n%%p. 12–13%%")).toEqual([card("Q", "A", "", 12)]);
    expect(parseGeneratedCards("## Q\n\nA\n\n%%[p. 7]%%")).toEqual([card("Q", "A", "", 7)]);
    expect(parseGeneratedCards("## What does [p. 70] show?\n\nSee p. 5 of it")[0].page).toBeUndefined();
    for (const bad of ["p. 0", "p. x", "page"]) expect(parseGeneratedCards(`## Q\n\nA\n\n%%${bad}%%`)[0].page).toBeUndefined();
  });

  it("drops text around the cards, and a card without a front or an answer", () => {
    const text = md("Here are your cards:", "", "## Q1", "", "## Q2", "", "A2", "", "##", "");
    expect(parseGeneratedCards(text).map((c) => c.front)).toEqual(["Q2"]);
  });

  it("keeps fronts and answers a note would read differently", () => {
    // In a note `#include` is a tag, and a section holding only a table is one card a row.
    const table = "| Term | Meaning |\n| --- | --- |\n| mean | average |";
    expect(parseGeneratedCards(`## What does #include do?\n\nIt copies a file in.\n\n## Compare\n\n${table}`)).toEqual([
      card("What does #include do?", "It copies a file in."),
      card("Compare", table),
    ]);
  });

  it("leaves headings inside code alone and turns others into bold lines", () => {
    const code = "```python\n## a comment\nx = 1  # one\n```";
    const [first, second] = parseGeneratedCards(`## Q1\n\n${code}\n\n## Q2\n\nIntro\n\n### **Part** one\n\nText`);
    expect(first.back).toBe(code);
    expect(second.back).toBe("Intro\n\n**Part one**\n\nText");
    // The note parser ends a card at a deeper heading; this one keeps its whole answer.
    expect(FlashcardParser.parseFlashcardsFromContent(serializeCards([second]), { headerLevels: 2 })[0].back).toBe(second.back);
  });

  it("reads a reply put inside one code fence", () => {
    expect(parseGeneratedCards("```markdown\n## Q1\n\nA1\n\n## Q2\n\n```js\nx\n```\n```")).toEqual([
      card("Q1", "A1"),
      card("Q2", "```js\nx\n```"),
    ]);
  });

  it("does not let a fence the model never closed swallow the cards after it", () => {
    expect(parseGeneratedCards("## Q1\n\n```js\nx\n\n## Q2\n\nA2").map((c) => c.front)).toEqual(["Q1", "Q2"]);
  });

  it("keeps the whole cards after such a fence when the reply was cut off", () => {
    const parser = new GenerationStreamParser();
    parser.push("## Q1\n\n```js\nx\n\n## Q2\n\nA2\n\n## Q3\n\nA3 with $x");
    expect(parser.finish(true).map((c) => c.front)).toEqual(["Q2"]);
  });
});

describe("exam questions", () => {
  it("reads a question's options as the answer and its reason as the notes", () => {
    const [q] = parseGeneratedCards("## Which?\n\n- [ ] A\n- [x] B\n\n---\n\nBecause.\n\n%%p. 2%%", "mcq");
    expect(q).toEqual(card("Which?", "- [ ] A\n- [x] B", "Because.", 2));
    expect(checkGeneratedMcq(q)).toMatchObject({ valid: true, mcq: { correct: [1], explanation: "Because." } });
  });

  it("keeps a scenario's questions and reasons in one card, and saves it as the exam reads it", () => {
    const [s, ...others] = parseGeneratedCards(SCENARIO, "scenario");
    expect(others).toEqual([]);
    expect(s).toMatchObject({ front: "A clinic's waiting times", notes: "", page: 12 });
    expect(s.back).not.toContain("p. 12");
    const check = checkGeneratedMcq(s);
    expect(check.valid && check.scenario?.questions.map((q) => q.explanation)).toEqual([
      "The one long wait pulls the mean up.",
      "Only the mean adds them all.",
    ]);
    const saved = FlashcardParser.parseFlashcardsFromContent(buildMcqMarkdown(s, 2), { headerLevels: 2, exam: true });
    expect(saved).toHaveLength(1);
  });

  it("drops a question the reply was cut off in, unless it already reads as one", () => {
    const cutOff = (text: string, form: GenerationForm): number => {
      const p = new GenerationStreamParser(form);
      return p.push(text).completed.length + p.finish().length;
    };
    expect(cutOff("## Which?\n\n- [ ] A\n- [ ] B", "mcq")).toBe(0);
    expect(cutOff("## Which?\n\n- [ ] A\n- [x] B\n- [ ]", "mcq")).toBe(0);
    expect(cutOff("## Which?\n\n- [ ] A\n- [x] B\n- [ ] C", "mcq")).toBe(1);
    expect(cutOff(SCENARIO.slice(0, SCENARIO.indexOf("### Which measure") + 20), "scenario")).toBe(0);
  });
});

describe("GenerationStreamParser", () => {
  it("finishes a card when the next heading starts", () => {
    const p = new GenerationStreamParser();
    expect(p.push("## Q1\n\nA1\n")).toEqual({ completed: [], partial: { front: "Q1", back: "A1", notes: "" } });
    expect(p.push("\n---\n\nn1\n\n#").completed).toEqual([]);
    const next = p.push("# Q2");
    expect(next.completed).toEqual([card("Q1", "A1", "n1")]);
    expect(next.partial).toEqual({ front: "Q2", back: "", notes: "" });
  });

  it("keeps marks that are still arriving out of the card on screen", () => {
    for (const tail of ["-", "--", "---", "#", "##", "%", "%%", "%%p. 1", "%%p. 12%", "**"]) {
      expect(new GenerationStreamParser().push(`## Q\n\nA\n\n${tail}`).partial).toEqual({ front: "Q", back: "A", notes: "" });
    }
    expect(new GenerationStreamParser().push("## Q\n\nA\n\n%%p. 12%%").partial).toEqual({ front: "Q", back: "A", notes: "" });
  });

  it("notices the covered marker however it arrives, and never shows it", () => {
    const p = new GenerationStreamParser();
    p.push("## Q\n\nA\n\n");
    expect(p.covered).toBe(false);
    for (const c of COVERED_MARKER) expect(p.push(c).partial?.back).toBe("A");
    expect(p.covered).toBe(true);
    expect(p.finish()).toEqual([card("Q", "A")]);
    const empty = new GenerationStreamParser();
    expect(empty.push(COVERED_MARKER)).toEqual({ completed: [], partial: null });
    expect([empty.covered, empty.finish()]).toEqual([true, []]);
  });

  it("gives the same cards however the reply is cut into pieces", () => {
    const reply = `Sure!\n\n## Q1\r\n\r\nA **bold** $x_1$\n\n---\n\nnote\n\n%%p. 3%%\n\n## Q2\n\n\`\`\`sh\n## no card\n\`\`\`\n\n${SCENARIO}\n\n%%covered%%`;
    for (const form of ["basic", "scenario"] as const) {
      const whole = parseGeneratedCards(reply, form);
      expect(whole).toHaveLength(3);
      for (let size = 1; size <= 17; size++) {
        const p = new GenerationStreamParser(form);
        const streamed: GeneratedCard[] = [];
        for (let i = 0; i < reply.length; i += size) streamed.push(...p.push(reply.slice(i, i + size)).completed);
        expect([...streamed, ...p.finish(false)]).toEqual(whole);
      }
    }
  });
});

describe("writing cards back for a rewrite", () => {
  it("round-trips fronts, answers, notes and pages", () => {
    const cards = [card("Q1", "A1\n\nmore", "n1", 4), card("Q2", "A2"), card("Q3", "A3", "", 9)];
    expect(parseGeneratedCards(serializeCards(cards))).toEqual(cards);
  });

  it("round-trips a scenario, and one stored with its reasons on WHY lines", () => {
    const [s] = parseGeneratedCards(SCENARIO, "scenario");
    expect(parseGeneratedCards(serializeCards([s]), "scenario")).toEqual([s]);
    const older = { ...s, back: s.back.replace(/^%%(.*)%%$/gm, "WHY: $1") };
    expect(older.back).toContain("WHY:");
    expect(parseGeneratedCards(serializeCards([older]), "scenario")).toEqual([s]);
  });
});

describe("the format the prompt asks for", () => {
  it("names the page label the source carries, and forbids guessing", () => {
    expect(generationFormat()).toContain(pageMarker(70));
    expect(generationFormat()).toContain("%%p. 70%%");
    expect(generationFormat()).toContain("Never guess a page.");
  });

  it("allows sub-headings for scenarios alone", () => {
    expect(generationFormat()).toContain("Write no other headings of any level");
    expect(generationFormat(true)).not.toContain("Write no other headings");
    expect(generationFormat(true)).toContain('"### "');
  });
});
