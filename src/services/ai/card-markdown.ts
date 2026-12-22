import { fencedLines, replaceComments } from "../../utils/comments";
import { FlashcardParser } from "../FlashcardParser";
import { buildHeaderParagraphCard, sourcePageNote } from "./compose";
import { checkCardFormat } from "./format-check";
import type { GeneratedCard, GenerationForm } from "./generation-prompt";
import { checkGeneratedMcq, isScenarioCard, scenarioBody } from "./mcq";

/** Generated cards are written as the notes Decks saves: a level-2 heading, the answer, notes after a `---`. */
const CARD_LEVEL = 2;
const CARD_HEADING = /^##\s+\S/;
const ANY_HEADING = /^#{1,6}\s+(\S.*)$/;
const COVERED = /%%\s*covered\s*%%/gi;
/** A reply put inside one code fence as a whole. */
const WRAPPER = /^\s*```(?:markdown|md)?[ \t]*\n(?=\s*##\s)/i;
/** A source page on a line of its own; the first of a range counts. */
const PAGE_NOTE = /^\s*\[?pp?\.\s*(\d{1,5})(?:\s*[-–,]\s*\d{1,5})*\]?\s*$/i;
const TRAILING_BREAK = /(?:^|\n)[ \t]*(?:-{3,}|\*{3,}|_{3,})\s*$/;
/** A last line that may still become a heading, a divider or a comment. */
const UNSETTLED_LINE = /(?:^|\n)[ \t]*(?:#{1,6}|-{1,3}|\*{1,3}|%)[ \t]*$/;

/** Cards written back as the markdown a model is asked to answer in. */
export function serializeCards(cards: readonly GeneratedCard[]): string {
  return cards
    .map((card) => {
      const back = scenarioBody(card.back).trim();
      const questions = back.search(/^###\s/m);
      if (!card.page || questions <= 0) return buildHeaderParagraphCard({ ...card, back }, CARD_LEVEL);
      // A scenario's page belongs to its case, ahead of the questions.
      const paged = `${back.slice(0, questions).trim()}\n\n%%${sourcePageNote(card.page)}%%\n\n${back.slice(questions)}`;
      return buildHeaderParagraphCard({ ...card, back: paged, page: undefined }, CARD_LEVEL);
    })
    .join("\n\n");
}

/** Where each card starts. A heading inside fenced code is part of an answer. */
function cardStarts(text: string, readFences = true): number[] {
  const lines = text.split("\n");
  const fenced = readFences ? fencedLines(lines) : [];
  const starts: number[] = [];
  let at = 0;
  lines.forEach((line, i) => {
    if (!fenced[i] && CARD_HEADING.test(line)) starts.push(at);
    at += line.length + 1;
  });
  return starts;
}

function sectionsOf(text: string, readFences = true): string[] {
  const starts = cardStarts(text, readFences);
  return starts.map((start, i) => text.slice(start, starts[i + 1]));
}

function endsInsideFence(text: string): boolean {
  // The added line is fenced only when a fence above it is still open.
  return fencedLines([...text.split("\n"), ""]).pop() === true;
}

/** Other headings end a card when its note is read, so an ordinary answer keeps them as bold lines. */
function headingsAsBold(body: string): string {
  const lines = body.split("\n");
  const fenced = fencedLines(lines);
  return lines
    .map((line, i) => {
      const heading = fenced[i] ? null : ANY_HEADING.exec(line);
      return heading ? `**${heading[1].replace(/\*\*/g, "").trim()}**` : line;
    })
    .join("\n");
}

/** One card's text, read by the rules that read a note; null without a front. */
function readSection(section: string, form: GenerationForm | undefined): GeneratedCard | null {
  const [heading, ...rest] = section.split("\n");
  const front = heading.replace(/^##\s+/, "").trim();
  if (!front) return null;
  const body = rest.join("\n");
  let page: number | undefined;
  const takePage = (line: string): boolean => {
    const found = PAGE_NOTE.exec(line);
    if (found) page ??= Number.parseInt(found[1], 10) || undefined;
    return found !== null;
  };

  if (form === "scenario" && isScenarioCard({ back: body })) {
    // The reasons stay as comments under their questions, where the exam reads them.
    const back = replaceComments(body, ({ inner }) => (takePage(inner) ? "" : `%%${inner}%%`));
    return { front, back: back.replace(TRAILING_BREAK, "").replace(/\n{3,}/g, "\n\n").trim(), notes: "", page };
  }
  const read = FlashcardParser.extractHeaderParagraphNotes(headingsAsBold(body));
  const notes = read.notes.split("\n").filter((line) => !takePage(line)).join("\n").trim();
  return { front, back: read.back.replace(TRAILING_BREAK, "").trim(), notes, page };
}

/** Text without what its end leaves unfinished: an open comment, or a line that is only a mark so far. */
function settled(section: string): string {
  let text = section;
  if (!endsInsideFence(text)) {
    const outside = replaceComments(text, ({ start, end }) => "x".repeat(end - start));
    const open = outside.lastIndexOf("%%");
    if (open >= 0) text = text.slice(0, open);
  }
  while (UNSETTLED_LINE.test(text)) text = text.replace(UNSETTLED_LINE, "");
  return text;
}

/** Whether a card the reply was cut off in can be used as it stands. */
function isWhole(card: GeneratedCard, form: GenerationForm | undefined): boolean {
  if (checkCardFormat(card).some((i) => i.field === "back" && (i.kind === "unclosed_math" || i.kind === "unbalanced_code"))) {
    return false;
  }
  return form === "mcq" || form === "scenario" ? checkGeneratedMcq(card).valid : true;
}

/**
 * Reads a streamed reply into cards. A card is finished once the next heading starts;
 * `finish` gives the last one, or drops it when the reply was cut off inside it.
 */
export class GenerationStreamParser {
  private buffer = "";
  private wrapped = false;
  /** Set once the model signals the source is exhausted. */
  covered = false;

  constructor(private readonly form?: GenerationForm) {}

  push(delta: string): { completed: GeneratedCard[]; partial: GeneratedCard | null } {
    this.buffer = (this.buffer + delta).replace(/\r\n/g, "\n");
    if (WRAPPER.test(this.buffer)) {
      this.wrapped = true;
      this.buffer = this.buffer.replace(WRAPPER, "");
    }
    // Taken out before cards are read, so it can never end up in one.
    const cards = this.buffer.replace(COVERED, "");
    if (cards !== this.buffer) this.covered = true;
    this.buffer = cards;

    const sections = sectionsOf(this.buffer);
    const current = sections.pop();
    if (current === undefined) return { completed: [], partial: null };
    this.buffer = current;
    const partial = readSection(settled(current), this.form);
    return {
      completed: this.read(sections),
      partial: partial && { front: partial.front, back: partial.back, notes: partial.notes },
    };
  }

  /** The cards still held when the reply ends; `cut` when it may have stopped mid-card. */
  finish(cut = true): GeneratedCard[] {
    let text = this.buffer;
    this.buffer = "";
    if (this.wrapped) text = text.replace(/\n```\s*$/, "");
    if (cardStarts(text).length === 0) return [];
    // A fence the model never closed would otherwise swallow every card after it.
    const sections = endsInsideFence(text) ? sectionsOf(text, false) : [text];
    const last = settled(sections.pop() ?? "");
    return this.read([...sections, last]).filter((card) => !cut || isWhole(card, this.form));
  }

  /** A card needs a front and a back. */
  private read(sections: readonly string[]): GeneratedCard[] {
    return sections
      .map((section) => readSection(section, this.form))
      .filter((card): card is GeneratedCard => card !== null && card.back !== "");
  }
}

/** Read a reply that arrived in full into cards. */
export function parseGeneratedCards(text: string, form?: GenerationForm): GeneratedCard[] {
  const parser = new GenerationStreamParser(form);
  const { completed } = parser.push(text);
  return [...completed, ...parser.finish(false)];
}
