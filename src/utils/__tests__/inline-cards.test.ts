import {
  DEFAULT_INLINE_DELIMITERS,
  inlineDelimitersFrom,
  inlineScanLines,
  maskInlineSpans,
  questionHasDelimiter,
  splitInlineCard,
  validateInlineDelimiters,
} from "../inline-cards";

const D = DEFAULT_INLINE_DELIMITERS;

describe("splitInlineCard", () => {
  it.each([
    ["Question::Answer", "Question", "Answer", false],
    ["Question :: Answer", "Question", "Answer", false],
    ["Question:::Answer", "Question", "Answer", true],
    ["Question ::: Answer", "Question", "Answer", true],
  ])("splits %s", (line, front, back, two) => {
    const split = splitInlineCard(line, D);
    expect(split).toMatchObject({ front, back, bidirectional: two });
  });

  it("refuses colon runs, empty sides and fenced divs", () => {
    expect(splitInlineCard("a::::b", D)).toBeNull();
    expect(splitInlineCard("::Answer", D)).toBeNull();
    expect(splitInlineCard("Question::", D)).toBeNull();
    expect(splitInlineCard("::: note", D)).toBeNull();
    expect(splitInlineCard(":::", D)).toBeNull();
  });

  it("strips list markers at any depth and keeps them", () => {
    expect(splitInlineCard("- Q::A", D)).toMatchObject({ front: "Q", marker: "- ", indent: "" });
    expect(splitInlineCard("    * Q::A", D)).toMatchObject({ front: "Q", marker: "* ", indent: "    " });
    expect(splitInlineCard("12. Q::A", D)).toMatchObject({ front: "Q", marker: "12. " });
  });

  it("never reads tasks, headings, quotes or table rows", () => {
    expect(splitInlineCard("- [ ] Q::A", D)).toBeNull();
    expect(splitInlineCard("- [x] Q::A", D)).toBeNull();
    expect(splitInlineCard("## Q::A", D)).toBeNull();
    expect(splitInlineCard("> Q::A", D)).toBeNull();
    expect(splitInlineCard("| Q::A | b |", D)).toBeNull();
  });

  it("ignores delimiters inside code, math, highlights, comments and links", () => {
    expect(splitInlineCard("`std::vector` is?::A container", D)).toMatchObject({
      front: "`std::vector` is?",
      back: "A container",
    });
    expect(splitInlineCard("$a::b$", D)).toBeNull();
    expect(splitInlineCard("==a::b==", D)).toBeNull();
    expect(splitInlineCard("%%a::b%%", D)).toBeNull();
    expect(splitInlineCard("[[Note::x]]", D)).toBeNull();
    expect(splitInlineCard("[text](http://x.org/a::b)", D)).toBeNull();
  });

  it("skips Dataview's bracketed fields", () => {
    expect(splitInlineCard("Rating [rating:: 5] today", D)).toBeNull();
    expect(splitInlineCard("Rating (rating:: 5) today", D)).toBeNull();
    expect(splitInlineCard("Q [k:: v]::A", D)).toMatchObject({ front: "Q [k:: v]", back: "A" });
  });

  it("takes notes from comments, drops tokens, SR comments and block ids", () => {
    const split = splitInlineCard("Q::A %%a note%% %%dk:t:0a6000k2x9%% <!--SR:!2026-01-01,3,250--> ^blk-1", D);
    expect(split).toMatchObject({ front: "Q", back: "A", notes: "a note" });
  });

  it("collects the line's tags from both sides", () => {
    const split = splitInlineCard("Capital #geo::Paris #France", D);
    expect(split).toMatchObject({ front: "Capital", back: "Paris", tags: ["geo", "france"] });
  });

  it("keeps a # inside code", () => {
    expect(splitInlineCard("Include?::`#include <x>`", D)).toMatchObject({ back: "`#include <x>`", tags: [] });
  });

  it("reads <br> in the answer as a line break", () => {
    expect(splitInlineCard("Q::one<br>two", D)?.back).toBe("one\ntwo");
  });

  it("uses custom delimiters", () => {
    const custom = { oneWay: ";;", twoWay: ";;;" };
    expect(splitInlineCard("Q;;A", custom)).toMatchObject({ front: "Q", back: "A", bidirectional: false });
    expect(splitInlineCard("Q;;;A", custom)).toMatchObject({ bidirectional: true });
    expect(splitInlineCard("Q::A", custom)).toBeNull();
  });

  it("refuses `Q:::A` once the two-way delimiter is no longer `:::`", () => {
    expect(splitInlineCard("Q:::A", { oneWay: "::", twoWay: ";;;" })).toBeNull();
  });
});

describe("maskInlineSpans", () => {
  it("keeps the length", () => {
    const line = "a `b` $c$ ==d== %%e%% [[f]] [g](h)";
    expect(maskInlineSpans(line)).toHaveLength(line.length);
  });
});

describe("inlineScanLines", () => {
  it("leaves out code, display math, block comments, quotes and tasks", () => {
    const lines = [
      "---", "tags: [x]", "---",
      "a::b",
      "```", "c::d", "```",
      "$$", "e::f", "$$",
      "%%", "g::h", "%%",
      "<!--", "i::j", "-->",
      "> k::l",
      "- [ ] m::n",
      "o::p",
    ];
    const scan = inlineScanLines(lines, { frontmatter: true });
    const scanned = lines.filter((_, i) => scan[i]);
    expect(scanned).toEqual(["a::b", "o::p"]);
  });

  it("treats a leading thematic break as body unless asked for frontmatter", () => {
    expect(inlineScanLines(["---", "a::b", "---"])[1]).toBe(true);
  });
});

describe("validateInlineDelimiters", () => {
  it.each([
    ["::", ":::", null],
    [";;", ";;;", null],
    ["::", ";;", null],
    [":", ":::", "characters"],
    ["::::;", ":::", "characters"],
    ["a:", ":::", "characters"],
    [": ", ":::", "characters"],
    ["==", ":::", "characters"],
    ["://", ":::", "url"],
    ["//", ":::", "url"],
    ["::", "::", "same"],
    ["::", "-::-", "overlap"],
  ])("%s / %s", (one, two, reason) => {
    expect(validateInlineDelimiters(one, two)?.reason ?? null).toBe(reason);
  });

  it("falls back to the defaults for unusable settings", () => {
    expect(inlineDelimitersFrom({ inlineDelimiter: "==", inlineReverseDelimiter: ":::" })).toEqual(D);
    expect(inlineDelimitersFrom({ inlineDelimiter: ";;", inlineReverseDelimiter: ";;;" })).toEqual({
      oneWay: ";;",
      twoWay: ";;;",
    });
  });
});

describe("questionHasDelimiter", () => {
  it("sees a delimiter outside code only", () => {
    expect(questionHasDelimiter("C3::C4?", D)).toBe(true);
    expect(questionHasDelimiter("`C3::C4`?", D)).toBe(false);
  });
});
