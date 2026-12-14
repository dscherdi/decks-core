import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { SqlJsValue } from "../database/sql-types";
import { DEFAULT_EXAM_SETTINGS } from "../database/types";
import type { DeckTree, TreeNode } from "../utils/deck-tree";

/** Where a question stands after its latest exam answers. */
export type ExamReadinessLevel = "secure" | "correct" | "missed" | "untried";

/** Question counts per level: secure is right in its last two attempts, correct only in the last. */
export interface ExamReadiness {
  secure: number;
  correct: number;
  missed: number;
  untried: number;
}

/** One ended exam attempt, as a deck card or row shows it. */
export interface ExamAttemptSummary {
  deckKey: string;
  endedAt: string;
  scorePct: number;
  passed: boolean;
}

/** Card types an exam can ask; the others never count toward readiness. */
export const EXAM_QUESTION_CARD_TYPES = ["header-paragraph", "table", "cloze", "multiple-choice"] as const;

export function emptyReadiness(): ExamReadiness {
  return { secure: 0, correct: 0, missed: 0, untried: 0 };
}

export function addReadiness(into: ExamReadiness, from: ExamReadiness | undefined): ExamReadiness {
  if (!from) return into;
  return {
    secure: into.secure + from.secure,
    correct: into.correct + from.correct,
    missed: into.missed + from.missed,
    untried: into.untried + from.untried,
  };
}

export function readinessTotal(readiness: ExamReadiness): number {
  return readiness.secure + readiness.correct + readiness.missed + readiness.untried;
}

/** Share of questions answered right last time, floored so 100 means every one. */
export function readinessPercent(readiness: ExamReadiness): number {
  const total = readinessTotal(readiness);
  if (total === 0) return 0;
  return Math.floor(((readiness.secure + readiness.correct) / total) * 100);
}

/** A question's level from its answers, newest first, one per attempt. */
export function readinessLevel(answers: readonly boolean[]): ExamReadinessLevel {
  if (answers.length === 0) return "untried";
  if (!answers[0]) return "missed";
  return answers.length > 1 && answers[1] ? "secure" : "correct";
}

interface CountRow {
  deck_id: string;
  count: number;
}

interface AnswerRow {
  deck_id: string;
  card: string;
  at: string;
  ok: number;
}

interface AttemptRow {
  deck_key: string;
  ended_at: string;
  score_pct: number;
  passed: number;
}

const marks = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

/** Readiness per deck, over its unsuspended cards that an exam can ask. */
export async function loadExamReadiness(
  db: Pick<IDatabaseService, "querySql">,
  deckIds: readonly string[]
): Promise<Map<string, ExamReadiness>> {
  const result = new Map<string, ExamReadiness>();
  if (deckIds.length === 0) return result;
  const types = EXAM_QUESTION_CARD_TYPES as readonly string[];
  const where = `f.deck_id IN (${marks(deckIds.length)}) AND f.suspended_at IS NULL AND f.type IN (${marks(types.length)})`;
  const params: SqlJsValue[] = [...deckIds, ...types];

  const counts = await db.querySql<CountRow>(
    `SELECT f.deck_id AS deck_id, COUNT(*) AS count FROM flashcards f WHERE ${where} GROUP BY f.deck_id`,
    params,
    { asObject: true }
  );
  // An exercise asks several parts under one card; it counts as right only when every part was.
  const answers = await db.querySql<AnswerRow>(
    `SELECT f.deck_id AS deck_id, a.flashcard_id AS card, s.ended_at AS at, MIN(a.is_correct) AS ok
     FROM exam_answers a
     JOIN exam_sessions s ON s.id = a.session_id
     JOIN flashcards f ON f.id = a.flashcard_id
     WHERE ${where}
     GROUP BY a.flashcard_id, a.session_id`,
    params,
    { asObject: true }
  );

  const byCard = new Map<string, { deckId: string; answers: { at: string; ok: boolean }[] }>();
  for (const row of answers) {
    let entry = byCard.get(row.card);
    if (!entry) {
      entry = { deckId: row.deck_id, answers: [] };
      byCard.set(row.card, entry);
    }
    entry.answers.push({ at: row.at, ok: Number(row.ok) === 1 });
  }

  for (const row of counts) result.set(row.deck_id, { ...emptyReadiness(), untried: Number(row.count) });
  for (const { deckId, answers: list } of byCard.values()) {
    const readiness = result.get(deckId);
    if (!readiness) continue;
    list.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    const level = readinessLevel(list.map((answer) => answer.ok));
    if (level === "untried" || readiness.untried === 0) continue;
    readiness[level] += 1;
    readiness.untried -= 1;
  }
  return result;
}

/** Ended attempts started from these decks, groups or custom decks, newest first. */
export async function loadExamAttempts(
  db: Pick<IDatabaseService, "querySql">,
  deckKeys: readonly string[],
  limit = 14
): Promise<ExamAttemptSummary[]> {
  if (deckKeys.length === 0) return [];
  const rows = await db.querySql<AttemptRow>(
    `SELECT deck_key, ended_at, score_pct, passed FROM exam_sessions
     WHERE deck_key IN (${marks(deckKeys.length)})
     ORDER BY ended_at DESC LIMIT ?`,
    [...deckKeys, limit],
    { asObject: true }
  );
  return rows.map((row) => ({
    deckKey: row.deck_key,
    endedAt: row.ended_at,
    scorePct: Number(row.score_pct),
    passed: Number(row.passed) === 1,
  }));
}

/** Attempts a deck card or pane draws, newest first. */
export const EXAM_ATTEMPTS_SHOWN = 14;

/** Readiness per deck and attempts per exam key, loaded once for a whole deck list. */
export interface ExamData {
  readiness: ReadonlyMap<string, ExamReadiness>;
  attempts: ReadonlyMap<string, readonly ExamAttemptSummary[]>;
}

export const NO_EXAM_DATA: ExamData = { readiness: new Map(), attempts: new Map() };

/** What a deck list shows of an exam deck, or of the exam decks in a folder. */
export interface ExamNumbers {
  readiness: ExamReadiness;
  /** The node's own attempts, newest first; empty for a folder. */
  attempts: readonly ExamAttemptSummary[];
  passMark: number;
  /** Exam decks counted: one for an exam deck itself. */
  exams: number;
  /** Exam decks with an attempt, and those whose latest attempt passed. */
  tried: number;
  passed: number;
  /** Every deck under the node is an exam deck, so readiness takes maturity's place. */
  onlyExams: boolean;
}

type ExamNode = Pick<TreeNode, "kind" | "fileDeck" | "group" | "customDeck" | "deckIds">;

/** A deck or tag group whose profile has exams on; custom decks keep review. */
export function nodeOpensExam(node: Pick<TreeNode, "fileDeck" | "group" | "customDeck">): boolean {
  if (node.customDeck) return false;
  return (node.fileDeck?.profile ?? node.group?.profile)?.examEnabled === true;
}

/** The key an exam started from this node is saved under. */
export function examKeyOf(node: Pick<TreeNode, "fileDeck" | "group">): string | null {
  return node.fileDeck?.id ?? node.group?.tag ?? null;
}

function deckIdsOf(node: Pick<TreeNode, "fileDeck" | "group" | "deckIds">): readonly string[] {
  if (node.fileDeck) return [node.fileDeck.id];
  return node.group?.deckIds ?? node.deckIds;
}

/** The decks and keys to load: exam file decks, and tag groups whose profile has exams on. */
export function examTargets(tree: DeckTree, examDeckIds: ReadonlySet<string>): { deckIds: string[]; keys: string[] } {
  const deckIds = new Set(examDeckIds);
  const keys = new Set(examDeckIds);
  const visit = (node: TreeNode): void => {
    if (node.group && nodeOpensExam(node)) {
      keys.add(node.group.tag);
      for (const id of node.group.deckIds) deckIds.add(id);
    }
    node.children.forEach(visit);
  };
  tree.sections.forEach((section) => section.children.forEach(visit));
  return { deckIds: [...deckIds], keys: [...keys] };
}

export async function loadExamData(
  db: Pick<IDatabaseService, "querySql">,
  targets: { deckIds: readonly string[]; keys: readonly string[] }
): Promise<ExamData> {
  if (targets.deckIds.length === 0 && targets.keys.length === 0) return NO_EXAM_DATA;
  const [readiness, all] = await Promise.all([
    loadExamReadiness(db, targets.deckIds),
    // Enough rows that each key keeps its own latest attempts.
    loadExamAttempts(db, targets.keys, Math.max(1, targets.keys.length) * EXAM_ATTEMPTS_SHOWN),
  ]);
  const attempts = new Map<string, ExamAttemptSummary[]>();
  for (const attempt of all) {
    const list = attempts.get(attempt.deckKey) ?? [];
    if (list.length < EXAM_ATTEMPTS_SHOWN) list.push(attempt);
    attempts.set(attempt.deckKey, list);
  }
  return { readiness, attempts };
}

/** An exam deck's numbers, or a folder's exam decks summed; null when the node holds no exam. */
export function examNumbersFor(node: ExamNode, data: ExamData, examDeckIds: ReadonlySet<string>): ExamNumbers | null {
  if (node.customDeck) return null;
  if (nodeOpensExam(node)) {
    const key = examKeyOf(node);
    const attempts = (key ? data.attempts.get(key) : undefined) ?? [];
    const profile = node.fileDeck?.profile ?? node.group?.profile;
    return {
      readiness: deckIdsOf(node).reduce((sum, id) => addReadiness(sum, data.readiness.get(id)), emptyReadiness()),
      attempts,
      passMark: profile?.examSettings?.passScorePct ?? DEFAULT_EXAM_SETTINGS.passScorePct,
      exams: 1,
      tried: attempts.length > 0 ? 1 : 0,
      passed: attempts[0]?.passed ? 1 : 0,
      onlyExams: true,
    };
  }
  if (node.kind === "leaf") return null;
  const ids = deckIdsOf(node);
  const exams = ids.filter((id) => examDeckIds.has(id));
  if (exams.length === 0) return null;
  let tried = 0;
  let passed = 0;
  for (const id of exams) {
    const latest = data.attempts.get(id)?.[0];
    if (!latest) continue;
    tried += 1;
    if (latest.passed) passed += 1;
  }
  return {
    readiness: exams.reduce((sum, id) => addReadiness(sum, data.readiness.get(id)), emptyReadiness()),
    attempts: [],
    passMark: DEFAULT_EXAM_SETTINGS.passScorePct,
    exams: exams.length,
    tried,
    passed,
    onlyExams: exams.length === ids.length,
  };
}

/** A folder's decks for its maturity: exam decks never leave new, so they stay out. */
export function studyDeckIds(ids: readonly string[], examDeckIds: ReadonlySet<string>): readonly string[] {
  return examDeckIds.size === 0 ? ids : ids.filter((id) => !examDeckIds.has(id));
}
