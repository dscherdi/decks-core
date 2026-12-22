import {
  blankClozeDeletions,
  blankCode,
  codeBlockLines,
  editProse,
  hasClozeDeletion,
  hadOtherClozeNumbers,
  keyedDeletionTexts,
  lineAlone,
  replaceClozeDeletions,
  scanClozeDeletions,
  scanDeletionsByLine,
} from "../cloze-scanner";

const MIXED = ["==One== and `==inline==`.", "```js", "if (a === b && c === d) {}", "```", "Then ==two== and ==three==."].join("\n");

describe("codeBlockLines", () => {
  const marks = (text: string): string => codeBlockLines(text.split("\n")).map((code) => (code ? "x" : ".")).join("");

  it.each([
    ["a closed fence", "a\n```\nb\n```\nc", ".xxx."],
    ["a tilde fence holding backticks", "~~~\n```\nb\n~~~\nc", "xxxx."],
    ["a longer fence holding a shorter one", "````\n```\nb\n```\n````\nc", "xxxxx."],
    ["an unclosed fence", "a\n```\nb", ".xx"],
    ["a fence inside a quote, which ends with it", "> ```\n> a\nb", "xx."],
    ["a fence that opens on a list marker", "- ```\n  a\n  ```\nb", "xxx."],
    ["a closing line with text, which closes nothing", "```\na\n``` b\n```\nc", "xxxx."],
    ["three backticks around inline code", "```a``` b\nc", ".."],
    ["an admonition, shown as markdown, with code in it", "````ad-tip\na\n```\nb\n```\nc\n````", "x.xxx.x"],
  ])("marks %s", (_label, text, expected) => {
    expect(marks(text)).toBe(expected);
  });
});

describe("deletions around code", () => {
  it("numbers what is left and keeps the older number for keys", () => {
    expect(scanClozeDeletions(MIXED).map((d) => [d.text, d.order, d.keyOrder, d.lineIndex, d.indexInLine])).toEqual([
      ["One", 0, 0, 0, 0],
      ["two", 1, 2, 4, 0],
      ["three", 2, 3, 4, 1],
    ]);
    expect(keyedDeletionTexts(MIXED)).toEqual(["One", "= b && c ", "two", "three"]);
  });

  it("agrees line by line and through the shortcuts", () => {
    expect(scanDeletionsByLine(MIXED.split("\n")).map((onLine) => onLine.length)).toEqual([1, 0, 0, 0, 2]);
    expect(hasClozeDeletion("```\na == b == c\n```")).toBe(false);
    expect(hasClozeDeletion("```\n==a==\n```")).toBe(true);
    expect(hadOtherClozeNumbers(MIXED)).toBe(true);
    expect(hadOtherClozeNumbers("`==a==` and ==b==")).toBe(false);
  });

  it("knows which sources were numbered otherwise before", () => {
    expect(hadOtherClozeNumbers("```\nx = ==5==\n```\n==b==")).toBe(false);
    expect(hadOtherClozeNumbers("```\nx = `==5==`\n```\n==b==")).toBe(true);
  });

  it("rewrites only the deletions", () => {
    expect(blankClozeDeletions(MIXED, "[...]")).toBe(
      ["[...] and `==inline==`.", "```js", "if (a === b && c === d) {}", "```", "Then [...] and [...]."].join("\n")
    );
    expect(replaceClozeDeletions("==a== $& ==b==", (d) => `${d.order}${d.text}`)).toBe("0a $& 1b");
  });

  it("blanks code without moving anything else", () => {
    expect(blankCode("a `b` c\n```\nd\n```\ne")).toBe("a     c\n   \n \n   \ne");
  });
});

it("edits prose and leaves code blocks as they are", () => {
  expect(editProse("a_b\n```\na_b\n```\na_b", (line) => line.replace("_", "\\_"))).toBe("a\\_b\n```\na_b\n```\na\\_b");
});

describe("lineAlone", () => {
  it("keeps the fences around a line of code, and only there", () => {
    const source = "a\n~~~js\none\n```\ntwo\n~~~\nb\n> ```\n> three";
    expect(lineAlone(source, 0)).toBe("a");
    expect(lineAlone(source, 4)).toBe("~~~js\ntwo\n~~~");
    expect(lineAlone(source, 6)).toBe("b");
    expect(lineAlone(source, 8)).toBe("> ```\n> three");
  });
});

describe("deletions in a code block", () => {
  const texts = (code: string, language = ""): string[] =>
    scanClozeDeletions(`\`\`\`${language}\n${code}\n\`\`\``).map((d) => d.text);

  it.each([
    ["a value", "x = ==5==", ["5"]],
    ["arguments", "foo(==a==, ==b==)", ["a", "b"]],
    ["a whole line", "==return x==", ["return x"]],
    ["a method", "list.==append==(1);", ["append"]],
    ["text inside a string", 'print("==Hello==")', ["Hello"]],
    ["text inside a template string", "`Hi ==${name}==`", ["${name}"]],
    ["a comment", "# ==why== it works", ["why"]],
    ["an answer holding a comparison", "if ==a == b==:", ["a == b"]],
    ["one beside a comparison", "if a == b: x = ==5==", ["5"]],
    ["markup", "<p>==text==</p>", ["text"]],
  ])("reads %s", (_label, code, expected) => {
    expect(texts(code)).toEqual(expected);
  });

  it.each([
    ["spaced comparisons", "if a == b and b == c:"],
    ["tight comparisons", "if a==b and b==c:"],
    ["strict comparisons", "if (a === b && c === d) {}"],
    ["tight strict comparisons", "a===b&&c===d"],
    ["inequality", "a !==b && c !==d"],
    ["compared strings", `"x"==y and y=="z"`],
    ["calls and indexes", "f()==1 or x[0]==2 or y==3"],
    ["pinned versions", "numpy==1.2 pandas==2.0"],
    ["a ruler", "# ===== Part ====="],
    ["a spaced heading", "== Part =="],
    ["part of a word", "get==Name==()"],
  ])("leaves %s alone", (_label, code) => {
    expect(texts(code)).toEqual([]);
  });

  it("skips a block that is drawn, and the fence line itself", () => {
    expect(texts("A ==text==> B", "mermaid")).toEqual([]);
    expect(scanClozeDeletions("```js title=\"==x==\"\na\n```")).toEqual([]);
  });

  it("gives one the older count missed a place after all others", () => {
    const source = "```js\nif (a == b) x = `==5==`\n```\n==b== and ==c==";
    expect(scanClozeDeletions(source).map((d) => [d.text, d.order, d.keyOrder, d.inCode])).toEqual([
      ["5", 0, 3, true],
      ["b", 1, 1, false],
      ["c", 2, 2, false],
    ]);
    expect(keyedDeletionTexts(source)).toEqual([" b) x = `", "b", "c", "5"]);
  });
});
