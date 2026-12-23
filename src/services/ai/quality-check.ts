import { labelledText, numberedBlocks } from "./check-reply";
import { mayBeWrong, type CheckedCard } from "./card-check";
import type { CardVerdict, RubricCode } from "./critique-prompt";
import type { GeneratedCard } from "./generation-prompt";
import { repairCardFormat } from "./format-check";
import { blankClozeDeletions, scanClozeDeletions } from "../../utils/cloze-scanner";

/** The question can trip up someone who knows the answer. */
export const WORDING_CODES = ["misleading", "ambiguous", "unclear"] as const;
/** The card is sound and hardly worth the time. */
export const WORTH_CODES = ["trivial", "side_detail"] as const;

export type WordingCode = (typeof WORDING_CODES)[number];
export type WorthCode = (typeof WORTH_CODES)[number];

export function isWordingCode(code: RubricCode): code is WordingCode {
  return (WORDING_CODES as readonly string[]).includes(code);
}

export function isWorthCode(code: RubricCode): code is WorthCode {
  return (WORTH_CODES as readonly string[]).includes(code);
}

const WORTH_ONLY = [["trivial"], ["side_detail"], ["trivial", "side_detail"], ["side_detail", "trivial"]];
/** A staged card someone should look at, as SQL: flagged for more than its worth. */
export const NEEDS_LOOK_SQL = `rubric_verdict = 'flagged' AND COALESCE(rubric_codes, '') NOT IN (${WORTH_ONLY.map((c) => `'${JSON.stringify(c)}'`).join(", ")})`;

/** What the check of a card's wording and worth said about it. */
export interface QualityFinding {
  id: string;
  code: WordingCode | WorthCode;
  why: string;
  /** The question worded better, for the same answer. */
  front?: string;
}

const LABELS = ["PROBLEM", "WHY", "FRONT"] as const;
const CODE_BY_PROBLEM = new Map<string, WordingCode | WorthCode>(
  [...WORDING_CODES, ...WORTH_CODES].map((code) => [code.toUpperCase(), code]),
);

const squeeze = (text: string): string => text.toLowerCase().replace(/[\s$]+/g, " ").trim();
/** Words long enough to carry an answer. */
const wordsOf = (text: string): string[] => text.toLowerCase().match(/\p{L}{5,}/gu) ?? [];
/** A short answer standing whole in the question. */
const MIN_ANSWER_CHARS = 3;

/** Whether a new question tells the answer where the old one did not. */
export function givesAnswerAway(front: string, card: Pick<GeneratedCard, "front" | "back">): boolean {
  const now = squeeze(front);
  const before = squeeze(card.front);
  const blanks = scanClozeDeletions(card.back).map((d) => d.text);
  const answers = (blanks.length > 0 ? blanks : [card.back]).map(squeeze).filter((a) => a.length >= MIN_ANSWER_CHARS);
  if (answers.some((a) => now.includes(a) && !before.includes(a))) return true;
  const known = new Set(wordsOf(card.front));
  const telling = new Set(wordsOf(blanks.length > 0 ? blanks.join(" ") : card.back).filter((w) => !known.has(w)));
  const told = new Set(wordsOf(front).filter((w) => telling.has(w)));
  return telling.size > 0 && told.size * 2 > telling.size;
}

/** The suggested question, or undefined when it changes nothing, tells the answer or loses the card's blanks. */
function usableFront(front: string, card: GeneratedCard): string | undefined {
  if (!front || front === card.front.trim()) return undefined;
  if (scanClozeDeletions(front).length !== scanClozeDeletions(card.front).length) return undefined;
  return givesAnswerAway(blankClozeDeletions(front, ""), card) ? undefined : front;
}

/** The findings in a reply that numbers cards from 1. Anything unreadable is left out. */
export function parseQualityCheck(reply: string, cards: readonly CheckedCard[]): QualityFinding[] {
  const found = new Map<string, QualityFinding>();
  for (const { n, lines } of numberedBlocks(reply)) {
    const asked = cards[n - 1];
    const text = labelledText(lines, LABELS);
    const code = CODE_BY_PROBLEM.get(/^[A-Z_]+/.exec(text.PROBLEM.toUpperCase())?.[0] ?? "");
    if (!asked || !code || !text.WHY || found.has(asked.id)) continue;
    const fixed = repairCardFormat({ front: text.FRONT, back: "", notes: text.WHY });
    const front = isWordingCode(code) ? usableFront(fixed.front.trim(), asked.card) : undefined;
    found.set(asked.id, { id: asked.id, code, why: fixed.notes, ...(front ? { front } : {}) });
  }
  return [...found.values()];
}

/** A finding as the verdict a staged card stores. */
export function qualityVerdict({ id, code, why, front }: QualityFinding): CardVerdict {
  return { id, verdict: "flagged", codes: [code], fix: [`WHY: ${why}`, ...(front ? [`FRONT: ${front}`] : [])].join("\n") };
}

type Judged = Pick<CardVerdict, "verdict" | "codes" | "fix">;

/** What the check said, read back from a card's verdict; null when another pass has the first word on it. */
function qualityOf(verdict: Judged | null | undefined): Omit<QualityFinding, "id"> | null {
  const code = verdict?.codes[0];
  if (!verdict || verdict.verdict !== "flagged" || !code || !(isWordingCode(code) || isWorthCode(code))) return null;
  const { WHY: why, FRONT: front } = labelledText(verdict.fix.split("\n"), ["WHY", "FRONT"]);
  // The rubric knows one of these codes too, and writes its remark without a label.
  return { code, why: why || verdict.fix.trim(), ...(front ? { front } : {}) };
}

/** What may trip someone up in a card's question; null when nothing was said about it. */
export function wordingOf(verdict: Judged | null | undefined): Omit<QualityFinding, "id"> | null {
  const said = qualityOf(verdict);
  return said && isWordingCode(said.code) ? said : null;
}

/** Why a card may not be worth learning; null when it has any other fault, which comes first. */
export function worthOf(verdict: Judged | null | undefined): Omit<QualityFinding, "id"> | null {
  return verdict?.codes.every(isWorthCode) ? qualityOf(verdict) : null;
}

/** How much a verdict has to say: a possible mistake, then the wording, the rubric, the worth, nothing. */
function weight(v: Judged): number {
  if (v.verdict !== "flagged") return 0;
  if (mayBeWrong(v)) return 4;
  if (v.codes.some(isWordingCode)) return 3;
  return v.codes.length > 0 && v.codes.every(isWorthCode) ? 1 : 2;
}

/** Whether a verdict holds more than the rubric's own judgement. */
const isChecked = (v: Judged): boolean =>
  v.verdict === "flagged" && (v.fix.startsWith("WHY:") || v.codes.some((c) => c === "wrong_fact" || c === "side_detail" || isWordingCode(c)));

/** Several passes judge a card, in any order: the weightiest speaks, with its own text, and the others' codes follow. */
export function joinVerdicts(current: CardVerdict | undefined, next: CardVerdict): CardVerdict {
  if (!current || current.id !== next.id) return next;
  // The rubric's second look replaces its first.
  if (!isChecked(current) && !isChecked(next)) return next;
  const nextLeads = weight(next) > weight(current) || (weight(next) === weight(current) && isChecked(next));
  const [lead, rest] = nextLeads ? [next, current] : [current, next];
  return rest.verdict === "flagged" ? { ...lead, codes: [...new Set([...lead.codes, ...rest.codes])] } : lead;
}
