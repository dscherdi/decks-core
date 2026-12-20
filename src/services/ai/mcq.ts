import { classifyExamBody } from "../ExamClassifier";
import { FlashcardParser } from "../FlashcardParser";
import type { ExamBodyClassification, ExamInvalidReason, ExamOption } from "../ExamClassifier";
import { headingHashes, sourcePageNote } from "./compose";
import type { GeneratedCard } from "./generation-prompt";

/** A generated question, once its body has been read as a task list. */
export interface StagedMcq {
  stem: string;
  options: ExamOption[];
  /** Indices into `options`; several means multi-select, graded all-or-nothing. */
  correct: number[];
  explanation: string;
}

/** A generated scenario: the case, and the questions that share it. */
export interface StagedScenario {
  shared: string;
  questions: StagedMcq[];
}

/** Why a generated card is not a usable question. */
export type McqProblem = ExamInvalidReason | "not-a-question";

export type McqCheck =
  | { valid: true; mcq: StagedMcq; scenario?: undefined }
  | { valid: true; scenario: StagedScenario; mcq?: undefined }
  | { valid: false; reason: McqProblem };

/** How many exam questions a checked card holds. */
export function checkedQuestionCount(check: McqCheck | null): number {
  if (!check?.valid) return 0;
  return check.scenario ? check.scenario.questions.length : 1;
}

const WHY_LINE = /^\s*(?:\*\*)?WHY(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/i;

/** A scenario's body as the exam reads it: each WHY line becomes the note under its question. */
export function scenarioBody(back: string): string {
  return back
    .split("\n")
    .map((line) => {
      const why = line.match(WHY_LINE);
      if (!why) return line;
      const reason = why[1].trim();
      return reason ? `%%${reason}%%` : "";
    })
    .join("\n");
}

/** A question card written as a scenario, its questions under headings, whether or not it reads cleanly. */
export function isScenarioCard(card: Pick<GeneratedCard, "back">): boolean {
  return /^#{1,6}\s+\S/m.test(card.back);
}

function correctOf(options: readonly ExamOption[]): number[] {
  return options.map((o, i) => (o.correct ? i : -1)).filter((i) => i >= 0);
}

/** A heading exercise whose questions all offer options. A leading section with
 *  no options is the case under a heading of its own. */
function checkScenario(
  classified: Extract<ExamBodyClassification, { kind: "exercise" }>,
): McqCheck {
  const items = [...classified.items];
  let shared = classified.shared;
  const first = items[0];
  if (first && first.kind === "typed" && items.length > 2) {
    shared = [shared, first.answer].filter(Boolean).join("\n\n");
    items.shift();
  }
  const questions: StagedMcq[] = [];
  for (const item of items) {
    if (item.kind !== "choice") return { valid: false, reason: "not-a-question" };
    questions.push({
      stem: item.stem,
      options: item.options,
      correct: correctOf(item.options),
      explanation: item.notes.trim(),
    });
  }
  return { valid: true, scenario: { shared, questions } };
}

/** Read a generated card as a question, using the classifier the parser and the
 *  exam surface already use. */
export function checkGeneratedMcq(card: GeneratedCard): McqCheck {
  const asScenario = classifyExamBody(scenarioBody(card.back));
  if (asScenario.kind === "exercise") return checkScenario(asScenario);
  // The classifier wants the body as the parser hands it over: a `%%…%%` left
  // in reads as a plain bullet and the question is called invalid.
  const { back, notes } = FlashcardParser.extractHeaderParagraphNotes(card.back);
  const classified = classifyExamBody(back);
  if (classified.kind === "plain") {
    return { valid: false, reason: "not-a-question" };
  }
  if (classified.kind === "invalid") {
    return { valid: false, reason: classified.reason };
  }
  // A generated card is one question; several checklists are not one.
  if (classified.kind === "exercise") {
    return { valid: false, reason: "mixed-list" };
  }
  const stem = classified.stem
    ? `${card.front}\n\n${classified.stem}`
    : card.front;
  return {
    valid: true,
    mcq: {
      stem,
      options: classified.options,
      correct: correctOf(classified.options),
      // An explanation the model put in the body counts too; NOTES wins.
      explanation: card.notes.trim() || notes.trim(),
    },
  };
}

function taskList(options: readonly ExamOption[]): string {
  return options.map((o) => `- [${o.correct ? "x" : " "}] ${o.text.replace(/\n/g, "\n  ")}`).join("\n");
}

/** A scenario as an exam exercise: the case under the card's heading, each
 *  question a heading one level down with its options and its reason. */
function buildScenarioMarkdown(card: GeneratedCard, heading: string, scenario: StagedScenario, level: number): string {
  const sub = headingHashes(Math.min(level + 1, 6));
  const note = [card.notes.trim(), card.page ? sourcePageNote(card.page) : ""].filter(Boolean).join("\n\n");
  const parts = [heading];
  if (scenario.shared.trim()) parts.push(scenario.shared.trim());
  if (note) parts.push(`%%${note}%%`);
  for (const q of scenario.questions) {
    const [title, ...rest] = q.stem.split("\n");
    parts.push(`${sub} ${title.trim()}`);
    const extra = rest.join("\n").trim();
    if (extra) parts.push(extra);
    parts.push(taskList(q.options));
    if (q.explanation) parts.push(`%%${q.explanation}%%`);
  }
  return parts.join("\n\n");
}

/** Render a question as the markdown Decks parses: a heading, a task list, and
 *  the explanation as a comment beneath it. */
export function buildMcqMarkdown(card: GeneratedCard, level: number): string {
  const check = checkGeneratedMcq(card);
  const heading = `${headingHashes(level)} ${card.front.trim().replace(/\n+/g, " ")}`;
  if (check.valid && check.scenario) return buildScenarioMarkdown(card, heading, check.scenario, level);
  if (!check.valid) {
    // Written as-is rather than dropped: a question the user chose to save is
    // theirs to fix, and silently omitting it would hide the problem.
    return `${heading}\n\n${card.back.trim()}`;
  }
  const options = taskList(check.mcq.options);
  // The page rides the comment, as it rides notes on other cards.
  const note = [check.mcq.explanation, card.page ? sourcePageNote(card.page) : ""]
    .filter(Boolean)
    .join("\n\n");
  const explanation = note ? `\n\n%%${note}%%` : "";
  return `${heading}\n\n${options}${explanation}`;
}

/** Full document body for a list of questions. */
export function buildMcqContent(
  cards: readonly GeneratedCard[],
  level: number,
): string {
  return cards.map((c) => buildMcqMarkdown(c, level)).join("\n\n");
}
