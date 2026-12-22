import { CHAT_DECK_RULES, chatFormat, chatRubric } from "./prompts";
import { rankUnits } from "./chat-reading";
import { bracketCards, citedCardNumbers } from "./page-citations";
import type { AiProviderId, RefactorImage } from "./types";
import type { AiNotebookAnswers } from "../../database/types";

/** Something the source covers that nothing has a card for yet. */
export interface AnswerGap {
  term: string;
  page: number | null;
}

export interface ChatAnswer {
  text: string;
  /** Pages the answer draws on, for the chips under it. */
  pages: number[];
  /** Cards of a ticked deck it cites, by the numbers they were sent under. */
  cards?: number[];
  gaps: AnswerGap[];
  /** Help the sources don't contain, shown apart and never cited. */
  beyond?: string;
  /** A tutor answer's question back to the reader. */
  check?: string;
}

export type ChatStyle = "default" | "tutor" | "custom";
export type ChatLength = "shorter" | "default" | "longer";

/** How a notebook's free questions are answered. */
export interface ChatAnswerOptions {
  style: ChatStyle;
  length: ChatLength;
  /** The user's own instruction, used with the custom style. */
  custom?: string;
  /** Allow help the sources don't contain, kept apart from the answer. */
  beyond: boolean;
}

export const DEFAULT_CHAT_ANSWERS: ChatAnswerOptions = { style: "default", length: "default", beyond: true };

/** The longest custom instruction a question carries. */
export const CHAT_CUSTOM_MAX = 300;

const CHAT_STYLES: readonly ChatStyle[] = ["default", "tutor", "custom"];
const CHAT_LENGTHS: readonly ChatLength[] = ["shorter", "default", "longer"];

/** Stored or sent options made whole: unknown values fall back to the defaults. */
export function chatAnswerOptions(value?: AiNotebookAnswers | null): ChatAnswerOptions {
  const style = CHAT_STYLES.find((s) => s === value?.style) ?? DEFAULT_CHAT_ANSWERS.style;
  const length = CHAT_LENGTHS.find((l) => l === value?.length) ?? DEFAULT_CHAT_ANSWERS.length;
  const custom = typeof value?.custom === "string" ? value.custom.trim().slice(0, CHAT_CUSTOM_MAX) : "";
  return {
    style,
    length,
    ...(custom ? { custom } : {}),
    beyond: typeof value?.beyond === "boolean" ? value.beyond : DEFAULT_CHAT_ANSWERS.beyond,
  };
}

/** Whether the options differ from the defaults, so the chip can name them. */
export function isDefaultChatAnswers(options: ChatAnswerOptions): boolean {
  return options.style === "default" && options.length === "default" && options.beyond;
}

/** One earlier exchange, so a follow-up question means something. */
export interface ChatTurn {
  question: string;
  answer: string;
}

export interface ChatRequest {
  question: string;
  /** Page-labelled source text, as `buildSectionContent` produces it. */
  source: string;
  /** Fronts of the cards already made, so "what did I miss" has something to
   *  compare against. */
  staged?: readonly string[];
  /** Concepts the ledger knows have no card — ground truth, not a guess. */
  uncovered?: readonly string[];
  /** Fronts of the cards already in the destination deck, capped by `deckForChat`. */
  deck?: readonly string[];
  /** The whole conversation so far; the service picks what fits. */
  history?: readonly ChatTurn[];
  /** Ranks older exchanges against the question, best first; keywords when absent. */
  rankTurns?: TurnRanker;
  /** Set by the service: older exchanges brought back whole, and the questions beyond the budget. */
  recalled?: readonly ChatTurn[];
  earlier?: readonly string[];
  /** How to answer a free question; absent keeps the brief answer from the sources only. */
  answers?: ChatAnswerOptions;
  /** Photos among the sources, sent with the question. */
  images?: readonly RefactorImage[];
  debug?: boolean;
}

/** The most photos one question carries; the backend refuses more. */
export const CHAT_MAX_IMAGES = 10;

/** A deck's fronts are a comparison list, not reading matter; past this many they only cost context. */
export const CHAT_DECK_CARDS = 150;

export function deckForChat(fronts: readonly string[]): string[] {
  return fronts.slice(0, CHAT_DECK_CARDS);
}

/** Older turns cost context without earning it; a follow-up reaches back a few. */
export const CHAT_HISTORY_TURNS = 6;

/** Characters of recent exchanges a question carries; local models have small context windows. */
export function chatHistoryChars(provider: AiProviderId): number {
  if (provider === "decks-pro") return 32_000;
  return provider === "openai-compatible" ? 8_000 : 24_000;
}

/** The list of questions beyond the budget, and how many older exchanges come back whole. */
export const CHAT_EARLIER_CHARS = 4_000;
export const CHAT_RECALLED_TURNS = 3;
const EARLIER_QUESTION_CHARS = 200;

/** Indices of `turns`, best match for the question first. */
export type TurnRanker = (question: string, turns: readonly ChatTurn[]) => number[] | Promise<number[]>;

/** What of the conversation a question carries. */
export interface ChatHistory {
  /** The newest exchanges that fit the budget, oldest first; always the last two. */
  recent: ChatTurn[];
  /** Older exchanges that relate to the question, oldest first. */
  recalled: ChatTurn[];
  /** The questions of the exchanges beyond the budget, oldest first. */
  earlier: string[];
}

export const keywordTurnRanker: TurnRanker = (question, turns) =>
  rankUnits(
    question,
    turns.map((t, i) => ({ sourceKey: "chat", sourceTitle: "", n: i, pdf: false, text: `${t.question}\n${t.answer}` })),
  )
    .filter((r) => r.score > 0)
    .map((r) => r.index);

/** Recent exchanges up to `budget` characters, plus the older ones the question needs and a list of the rest. */
export async function selectChatHistory(
  history: readonly ChatTurn[],
  question: string,
  budget: number,
  rank: TurnRanker = keywordTurnRanker,
): Promise<ChatHistory> {
  let start = history.length;
  let used = 0;
  while (start > 0) {
    const turn = history[start - 1];
    const size = turn.question.length + turn.answer.length;
    if (history.length - start >= 2 && used + size > budget) break;
    used += size;
    start--;
  }
  const older = history.slice(0, start);
  if (older.length === 0) return { recent: [...history], recalled: [], earlier: [] };
  const ranked = await Promise.resolve(rank(question, older)).catch(() => keywordTurnRanker(question, older));
  const picked = [...new Set(ranked)]
    .filter((i) => i >= 0 && i < older.length)
    .slice(0, CHAT_RECALLED_TURNS)
    .sort((a, b) => a - b);
  const earlier: string[] = [];
  let listed = 0;
  for (const turn of older) {
    const line = turn.question.length > EARLIER_QUESTION_CHARS ? `${turn.question.slice(0, EARLIER_QUESTION_CHARS - 1)}…` : turn.question;
    if (listed + line.length > CHAT_EARLIER_CHARS) break;
    earlier.push(line);
    listed += line.length;
  }
  return { recent: history.slice(start), recalled: picked.map((i) => older[i]), earlier };
}

export function recentTurns(
  history: readonly ChatTurn[],
  limit = CHAT_HISTORY_TURNS,
): ChatTurn[] {
  return history.slice(-limit);
}

/** An answer as a later question's history reads it, outside help and question back included. */
export function turnAnswerText(answer: Pick<ChatAnswer, "text" | "beyond" | "check">): string {
  const parts = [answer.text];
  if (answer.beyond) parts.push(`Not from the source: ${answer.beyond}`);
  if (answer.check) parts.push(`Your question back: ${answer.check}`);
  return parts.join("\n\n");
}

/** Messages for a bring-your-own-key answer; the backend builds its own. */
export function buildChatMessages(req: ChatRequest): {
  system: string;
  user: string;
} {
  const parts: string[] = [
    req.source.trim()
      ? `Here is the source:\n\n${req.source}`
      : "Here is the source: the attached photos.",
  ];
  if (req.staged?.length) {
    parts.push(
      `Cards already made from it:\n${req.staged.map((f) => `- ${f}`).join("\n")}`,
    );
  }
  if (req.deck?.length) {
    parts.push(
      `Cards already in the destination deck:\n${deckForChat(req.deck).map((f) => `- ${f}`).join("\n")}`,
    );
  }
  if (req.uncovered?.length) {
    parts.push(
      `Concepts in the source with no card yet:\n${req.uncovered
        .map((t) => `- ${t}`)
        .join("\n")}`,
    );
  }
  if (req.earlier?.length) {
    parts.push(
      `Questions asked earlier in this chat, oldest first (their answers are not repeated here):\n${req.earlier
        .map((q, i) => `${i + 1}. ${q}`)
        .join("\n")}`,
    );
  }
  for (const turn of req.recalled ?? []) {
    parts.push(`An earlier exchange that relates to this question:\nEarlier question: ${turn.question}\nYour answer: ${turn.answer}`);
  }
  for (const turn of req.history ?? []) {
    parts.push(`Earlier question: ${turn.question}\nYour answer: ${turn.answer}`);
  }
  parts.push(`Question: ${req.question}`);
  return {
    system: [chatRubric(req.answers), ...(sourceHasCards(req.source) ? [CHAT_DECK_RULES] : []), chatFormat(req.answers)].join("\n\n"),
    user: parts.join("\n\n---\n\n"),
  };
}

/** What an answer was read from: no deck, a deck beside pages or notes, or decks alone. */
export type AnswerSource = "pages" | "mixed" | "cards";

/** Whether a chat source holds a deck's numbered cards. */
export function sourceHasCards(source: string): boolean {
  return /^\[cards? \d+(?:–\d+)?\] /m.test(source);
}

const LABEL_RE = /^\s*(ANSWER|BEYOND|CHECK|PAGES|GAP)\s*:(.*)$/;
/** Only for a reply with no capital labels at all; otherwise "Check: …" inside an answer would split it. */
const LOOSE_LABEL_RE = /^\s*(ANSWER|BEYOND|CHECK|PAGES|GAP)\s*:(.*)$/i;
const REMOTE_IMAGE_MD_RE = /!\[([^\]]*)\]\(\s*<?(?:https?:)?\/\/[^)]*\)/gi;
const REMOTE_IMAGE_HTML_RE = /<img\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\/[^>]*>/gi;
const REMOTE_REF_DEF_RE = /^\s*\[[^\]]+\]:\s*<?(?:https?:)?\/\/\S*.*$/gim;

/** An answer never loads a remote image: one planted by a source could carry the reader's text to its host. */
export function withoutRemoteImages(text: string): string {
  return text
    .replace(REMOTE_IMAGE_MD_RE, (_, alt: string) => alt.trim())
    .replace(REMOTE_IMAGE_HTML_RE, "")
    .replace(REMOTE_REF_DEF_RE, "");
}

const EMPTY_PART_RE = /^[\s(]*(none|n\/a|nothing|empty|-|–|—)?[\s.)]*$/i;
const GAP_PAGE_RE = /p\.?\s*(\d{1,5})\s*$/i;

/**
 * Parse an answer. Forgiving in the same way the other parsers are: a reply
 * with no labels at all is taken as the answer rather than thrown away. With
 * `sent` "cards" only decks were read, so a bare number is a card, not a page.
 */
export function parseChatAnswer(raw: string, sent: AnswerSource = "pages"): ChatAnswer {
  const answer: string[] = [];
  const beyond: string[] = [];
  const check: string[] = [];
  const pages: number[] = [];
  /** Cards named on the PAGES line. */
  const listed: number[] = [];
  const gaps: AnswerGap[] = [];
  let current: "answer" | "beyond" | "check" | "pages" | null = null;
  let sawLabel = false;
  const lines = raw.split("\n");
  const labelRe = lines.some((line) => LABEL_RE.test(line)) ? LABEL_RE : LOOSE_LABEL_RE;
  for (const line of lines) {
    const m = labelRe.exec(line);
    if (m) {
      sawLabel = true;
      const label = m[1].toUpperCase();
      if (label === "GAP") {
        current = null;
        const body = m[2].trim();
        if (!body) continue;
        const hit = GAP_PAGE_RE.exec(body);
        gaps.push({
          term: body
            .replace(GAP_PAGE_RE, "")
            .replace(/[·|(,\-–—\s]+$/, "")
            .trim(),
          page: hit ? Number.parseInt(hit[1], 10) : null,
        });
        continue;
      }
      current = label === "ANSWER" ? "answer" : label === "BEYOND" ? "beyond" : label === "CHECK" ? "check" : "pages";
      if (current === "pages") readPagesLine(m[2]);
      else partOf(current).push(m[2]);
      continue;
    }
    if (current === "pages") readPagesLine(line);
    else if (current) partOf(current).push(line);
  }
  function readPagesLine(line: string): void {
    const cards = line.match(CARD_REFS_RE) ?? [];
    listed.push(...cards.flatMap(readNumbers));
    const rest = readNumbers(line.replace(CARD_REFS_RE, " "));
    if (sent === "cards") listed.push(...rest);
    else pages.push(...rest);
  }
  function partOf(part: "answer" | "beyond" | "check"): string[] {
    return part === "answer" ? answer : part === "beyond" ? beyond : check;
  }
  const withCards = (text: string): string => (sent === "pages" ? text : bracketCards(text));
  const extra = (lines: string[]): string => {
    const text = withoutRemoteImages(lines.join("\n")).trim();
    return EMPTY_PART_RE.test(text) ? "" : withCards(text);
  };
  const outside = extra(beyond);
  const back = extra(check);
  const text = withCards(withoutRemoteImages(sawLabel ? answer.join("\n") : raw).trim());
  const inText = sent === "pages" ? [] : citedCardNumbers([text, outside, back].join("\n"));
  const cards = inText.length > 0 ? inText : sent === "pages" ? [] : [...new Set(listed)];
  return {
    text,
    pages: sent === "cards" ? [] : [...new Set(pages)].sort((a, b) => a - b),
    ...(cards.length > 0 ? { cards } : {}),
    gaps: gaps.filter((g) => g.term !== ""),
    ...(outside ? { beyond: outside } : {}),
    ...(back ? { check: back } : {}),
  };
}

/** "card 3", or a list after the plural: "cards 3, 4 and 7". */
const CARD_REFS_RE = /\bcards\s*\d{1,5}(?:\s*(?:[,;–-]|and)\s*\d{1,5})*|\bcard\s*\d{1,5}/gi;

function readNumbers(text: string): number[] {
  return (text.match(/\d{1,5}/g) ?? []).map((n) => Number.parseInt(n, 10));
}
