import { buildMcqMarkdown, checkGeneratedMcq, checkedQuestionCount, scenarioBody } from "../mcq";
import { classifyExamBody } from "../../ExamClassifier";
import { actionForm, actionInstruction } from "../notebook";
import { scenarioSizes } from "../exam-blueprint";
import { buildCritiqueMessages, settleVerdicts } from "../critique-prompt";
import { buildGenerationMessages } from "../generation-prompt";
import type { GeneratedCard } from "../generation-prompt";
import type { AiTurnAction } from "../../../database/types";

const CASE = "A clinic records nine waiting times in minutes: 4, 6, 7, 7, 9, 12, 15, 18 and 52.";

const SCENARIO_BACK = [
  CASE,
  "",
  "### Which number is the typical wait?",
  "- [ ] The mean, 14.4",
  "- [x] The median, 9",
  "- [ ] The mode, 7",
  "WHY: The one long wait pulls the mean up.",
  "",
  "### The 52 was a typo for 25. Which measure changes?",
  "- [x] The mean",
  "- [ ] The median",
  "- [ ] The mode",
  "WHY: Only the mean uses every value.",
].join("\n");

const card = (back: string, front = "A clinic's waiting times", extra: Partial<GeneratedCard> = {}): GeneratedCard => ({
  front,
  back,
  notes: "",
  ...extra,
});

describe("scenarios", () => {
  it("reads a scenario as its case and its questions", () => {
    const check = checkGeneratedMcq(card(SCENARIO_BACK));
    expect(check.valid).toBe(true);
    if (!check.valid || !check.scenario) throw new Error("not a scenario");
    expect(check.scenario.shared).toBe(CASE);
    expect(check.scenario.questions.map((q) => q.stem)).toEqual([
      "Which number is the typical wait?",
      "The 52 was a typo for 25. Which measure changes?",
    ]);
    expect(check.scenario.questions[0].correct).toEqual([1]);
    expect(check.scenario.questions[1].explanation).toBe("Only the mean uses every value.");
    expect(checkedQuestionCount(check)).toBe(2);
  });

  it("turns WHY lines into the notes under each question", () => {
    expect(scenarioBody("- [x] A\nWHY: because")).toBe("- [x] A\n%%because%%");
    expect(scenarioBody("**Why:** because")).toBe("%%because%%");
  });

  it("takes a leading section with no options as the case", () => {
    const back = ["### Scenario", CASE, "", SCENARIO_BACK.split("\n").slice(2).join("\n")].join("\n");
    const check = checkGeneratedMcq(card(back));
    if (!check.valid || !check.scenario) throw new Error("not a scenario");
    expect(check.scenario.shared).toBe(CASE);
    expect(check.scenario.questions).toHaveLength(2);
  });

  it("refuses a scenario with a question that has no options", () => {
    const back = `${SCENARIO_BACK}\n\n### Name the outlier.\nThe 52.`;
    const check = checkGeneratedMcq(card(back));
    expect(check.valid).toBe(false);
  });

  it("still reads a single question as before", () => {
    const check = checkGeneratedMcq(card("- [ ] A\n- [x] B", "Which?"));
    expect(check.valid && check.mcq?.correct).toEqual([1]);
    expect(checkedQuestionCount(check)).toBe(1);
  });

  it("saves a scenario as an exercise the exam reads back", () => {
    const md = buildMcqMarkdown(card(SCENARIO_BACK, "A clinic's waiting times", { page: 4, notes: "Robust measures." }), 2);
    const lines = md.split("\n");
    expect(lines[0]).toBe("## A clinic's waiting times");
    expect(md).toContain("### Which number is the typical wait?");
    expect(md).not.toContain("WHY:");

    const back = classifyExamBody(lines.slice(1).join("\n").trim());
    expect(back.kind).toBe("exercise");
    if (back.kind !== "exercise") return;
    expect(back.shared).toBe(CASE);
    expect(back.items.map((i) => i.kind)).toEqual(["choice", "choice"]);
    expect(back.items[0].notes).toBe("The one long wait pulls the mean up.");
    expect(back.notes).toContain("p. 4");
    expect(back.notes).toContain("Robust measures.");
  });

  it("puts the questions one heading level below the card", () => {
    const md = buildMcqMarkdown(card(SCENARIO_BACK), 1);
    expect(md.split("\n")[0]).toBe("# A clinic's waiting times");
    expect(md).toContain("\n## Which number is the typical wait?");
  });
});

describe("scenario plans", () => {
  it("splits a section's questions into scenarios of two to four", () => {
    expect(scenarioSizes(1)).toEqual([]);
    expect(scenarioSizes(2)).toEqual([2]);
    expect(scenarioSizes(4)).toEqual([4]);
    expect(scenarioSizes(5)).toEqual([3, 2]);
    expect(scenarioSizes(10)).toEqual([4, 3, 3]);
    for (let n = 2; n <= 40; n++) {
      const sizes = scenarioSizes(n);
      expect(sizes.reduce((a, b) => a + b, 0)).toBe(n);
      expect(sizes.every((s) => s >= 2 && s <= 4)).toBe(true);
    }
  });

  const section = (count: number) => ({ id: "c1", title: "Describing data", startPage: 2, endPage: 7, count });
  const action = (count: number, style?: "single" | "scenario"): AiTurnAction => ({
    id: "questions",
    sourceKey: "pdf:1",
    sections: [section(count)],
    ...(style ? { style } : {}),
  });

  it("asks for scenarios only when the style says so and the section can hold one", () => {
    expect(actionForm(action(5))).toBe("mcq");
    expect(actionForm(action(5, "scenario"))).toBe("scenario");
    expect(actionForm(action(1, "scenario"))).toBe("mcq");
    expect(actionForm({ id: "more", of: "t1" })).toBe("basic");
  });

  it("names the scenarios and their sizes in the instruction", () => {
    expect(actionInstruction(action(5, "scenario"))).toBe(
      'Write 2 scenarios on "Describing data", pages 2–7, with 3 and 2 questions.',
    );
    expect(actionInstruction(action(3, "scenario"))).toBe(
      'Write 1 scenario on "Describing data", pages 2–7, with 3 questions.',
    );
    expect(actionInstruction(action(3))).toBe('Write 3 multiple-choice questions on "Describing data", pages 2–7.');
  });

  it("gives a scenario run its own format and checks", () => {
    expect(buildGenerationMessages({ prompt: "x", cardType: "scenario" }).system).toContain("### ");
    expect(buildGenerationMessages({ prompt: "x", cardType: "mcq" }).system).not.toContain("scenario");
    const critique = buildCritiqueMessages({ cards: [], cardType: "scenario" }).system;
    expect(critique).toContain("case_not_needed");
    expect(critique).toContain("apply to each question");
    expect(buildGenerationMessages({ prompt: "x", cardType: "scenario" }).system).toContain("applies to each question");
    expect(critique).toContain("length_cue");
  });

  it("drops scenario codes from a lone question", () => {
    const verdict = { id: "a", verdict: "flagged" as const, codes: ["cross_cue" as const], fix: "x" };
    const cards = [{ id: "a", card: card("- [x] A\n- [ ] B", "Q?") }];
    expect(settleVerdicts([verdict], cards, "mcq")[0].verdict).toBe("pass");
    expect(settleVerdicts([verdict], cards, "scenario")[0].codes).toEqual(["cross_cue"]);
  });
});
