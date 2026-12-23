import { splitBreadcrumb, titleMarkdown } from "../title-markdown";

describe("splitBreadcrumb", () => {
  it("splits a heading path at its separators", () => {
    expect(splitBreadcrumb("Chapter 1 > Section 2 > Part")).toEqual(["Chapter 1", "Section 2", "Part"]);
    expect(splitBreadcrumb("One heading")).toEqual(["One heading"]);
  });

  it("gives nothing for an empty path", () => {
    expect(splitBreadcrumb("")).toEqual([]);
    expect(splitBreadcrumb("  ")).toEqual([]);
  });

  it("keeps a > inside a formula or code with its heading", () => {
    expect(splitBreadcrumb("Limits > Case $n > 0$ > Proof")).toEqual(["Limits", "Case $n > 0$", "Proof"]);
    expect(splitBreadcrumb("Alerts > Rule `failed > 5`")).toEqual(["Alerts", "Rule `failed > 5`"]);
  });

  it("still splits between headings with a lone dollar or prices", () => {
    expect(splitBreadcrumb("Costs in $ > Below $5 > Above $10")).toEqual(["Costs in $", "Below $5", "Above $10"]);
  });
});

describe("titleMarkdown", () => {
  it("leaves formulas, code and emphasis for the renderer", () => {
    const title = String.raw`DPLL on $\{\{p, \lnot q\}\}$ with **unit** clauses and ` + "`a[i]`";
    expect(titleMarkdown(title)).toBe(title);
  });

  it("keeps the words of links and the names of pictures", () => {
    expect(titleMarkdown("See [[Note|the note]] and [[Other]]")).toBe("See the note and Other");
    expect(titleMarkdown("From [the docs](https://example.com/a)")).toBe("From the docs");
    expect(titleMarkdown("![[Media/Heart notes/heart.png|300]] and ![valves](v.png)")).toBe("heart.png and valves");
  });

  it("does not read a link inside code or a formula", () => {
    expect(titleMarkdown("`[[x]]` and $[a](b)$")).toBe("`[[x]]` and $[a](b)$");
  });

  it("puts line breaks on one line", () => {
    expect(titleMarkdown("First<br>second\n third")).toBe("First second third");
  });

  it("escapes what would open a block", () => {
    expect(titleMarkdown("1. Basics")).toBe("1\\. Basics");
    expect(titleMarkdown("2) Next")).toBe("2\\) Next");
    expect(titleMarkdown("- item")).toBe("\\- item");
    expect(titleMarkdown("# one")).toBe("\\# one");
    expect(titleMarkdown("> quote")).toBe("\\> quote");
    expect(titleMarkdown("---")).toBe("\\---");
  });

  it("leaves emphasis, negative numbers and versions at the start alone", () => {
    for (const title of ["**Bold** start", "*Italic* start", "-5 degrees", "3.5 volts", "#1 rule"]) {
      expect(titleMarkdown(title)).toBe(title);
    }
  });
});
