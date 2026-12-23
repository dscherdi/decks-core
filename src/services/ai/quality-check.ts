import { labelledText } from "./check-reply";
import type { CardVerdict, RubricCode } from "./critique-prompt";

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
