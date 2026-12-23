/**
 * Headless exam attempt engine: eligibility pool, question draw, free
 * navigation with editable answers, objective grading, and the persisted
 * row shapes. The UI is a thin view over this class.
 */

import type {
  ExamAnswer,
  ExamDeckKind,
  ExamGradingMethod,
  ExamQuestionType,
  ExamSession,
  ExamSettings,
  Flashcard,
  TypedGradingMode,
} from "../database/types";
import { classifyExamBody, type ExamBodyClassification, type ExamOption } from "./ExamClassifier";
import {
  examExpectedAnswer,
  expectedAnswerFits,
  isCodeCloze,
  indexSetsEqual,
  isTypedAnswerCorrect,
  localMeaningVerdict,
  wholeAnswerOf,
} from "./ExamGrading";
import { sampleWithoutReplacement, shuffleInPlace } from "../utils/sampling";
import { lineAlone, replaceClozeDeletions, scanClozeDeletions } from "../utils/cloze-scanner";

const PROMPT_SNAPSHOT_LENGTH = 200;

// Sentinel the UI swaps for the answer input; inert sibling blanks render
// as plain placeholders so no other question's answer is revealed.
export const EXAM_TARGET_BLANK = "⟦DECKS-EXAM-BLANK⟧";
export const EXAM_INERT_BLANK = "____";
// The target blank where a question is shown as text, as review masks a deletion.
const EXAM_TEXT_BLANK = "[...]";

/** An exercise's title and the text its questions share. */
export interface ExamMaterial {
  key: string;
  heading: string;
  body: string;
}

export interface ExamQuestion {
  card: Flashcard;
  /** Unique within a pool: the card id, with the sub-question number for an exercise. */
  key: string;
  kind: ExamQuestionType;
  stem: string;
  options: ExamOption[] | null; // file order — grading indices
  displayOrder: number[] | null; // presentation permutation
  expectedAnswer: string | null;
  /** The whole answer as written, for the student to compare their own with; null for options. */
  wholeAnswer: string | null;
  /** The answer is code: shown as written, not as markdown. */
  answerInCode?: boolean;
  isCloze: boolean;
  clozeContext: string | null; // cloze body (the front when there is no back), blanked, target = sentinel
  notes: string;
  /** Questions with the same key are drawn together and in order; null stands alone. */
  exerciseKey: string | null;
  /** The exercise's title and text; null for a question that stands alone. */
  material: ExamMaterial | null;
}

/** A drawn or photographed answer. */
export interface ExamAnswerImage {
  mimeType: string;
  dataBase64: string;
}

export type ExamGivenAnswer =
  | { kind: "options"; selected: number[] }
  | { kind: "typed"; text: string; selfVerdict: boolean | null }
  /** `label` names the picture ("Drawing") where nothing was read from it. */
  | { kind: "picture"; image: ExamAnswerImage; label: string; selfVerdict: boolean | null };

export interface ExamQuestionOutcome {
  index: number;
  isCorrect: boolean;
  gradingMethod: ExamGradingMethod;
  correctAnswerText: string;
  /** The typed text or chosen options; for a picture, what was read from it. */
  givenAnswerText: string;
  /** What was wrong or missing, for the results on screen. */
  note?: string;
  /** Text was read from the picture. */
  read?: boolean;
  /** The picture itself, for the results on screen. */
  image?: ExamAnswerImage;
}

export type ExamSkipReason =
  | "not-exam-deck"
  | "unsupported-type"
  | "invalid-question"
  | "answer-too-long";

/** An answer for the backend to judge by meaning: typed, or a picture with `given` empty. */
export interface ExamJudgeItem {
  /** The question index, as a string. */
  id: string;
  prompt: string;
  expected: string;
  given: string;
  context?: string;
  image?: ExamAnswerImage;
}

/** What a judged answer came back with. */
export interface ExamJudgeRemarks {
  /** What was wrong or missing. */
  note?: string;
  /** What was read from a picture. */
  read?: string;
}

/** The longest typed answer that is judged, in characters. */
export const MAX_EXAM_ANSWER_LENGTH = 6000;
const JUDGE_LIMITS = { prompt: 4000, expected: 6000, context: 1500 };

export interface ExamPool {
  eligible: ExamQuestion[];
  skipped: Array<{ card: Flashcard; reason: ExamSkipReason }>;
}

/** An answer key as markdown: a blank inside code stays code. */
export function examAnswerMarkdown(question: Pick<ExamQuestion, "answerInCode">, text: string): string {
  if (!question.answerInCode || !text.trim()) return text;
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  if (text.includes("\n")) {
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `${fence}\n${text}\n${fence}`;
  }
  const ticks = "`".repeat(longest + 1);
  return longest > 0 ? `${ticks} ${text} ${ticks}` : `${ticks}${text}${ticks}`;
}

function truncatePrompt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= PROMPT_SNAPSHOT_LENGTH
    ? flat
    : `${flat.slice(0, PROMPT_SNAPSHOT_LENGTH - 1)}…`;
}

/**
 * The card body with every cloze segment blanked. Only the target segment
 * becomes the sentinel (the answer input); siblings from the same body may
 * be other questions in the same exam, so none are ever revealed. Hidden
 * context reduces the body to the target's own line, as in review.
 */
function buildClozeContext(
  back: string,
  clozeOrder: number,
  showContext: boolean
): string {
  let targetLineIndex = 0;
  const blanked = replaceClozeDeletions(back, (deletion) => {
    if (deletion.order !== clozeOrder) return EXAM_INERT_BLANK;
    targetLineIndex = deletion.lineIndex;
    return EXAM_TARGET_BLANK;
  });
  return showContext ? blanked : lineAlone(blanked, targetLineIndex);
}

/** A blanked sentence cut to the limit around its target, which must stay in view. */
function cutAroundBlank(sentence: string, blank: string, limit: number): string {
  if (sentence.length <= limit) return sentence;
  const middle = sentence.indexOf(blank) + Math.floor(blank.length / 2);
  const start = Math.min(Math.max(0, middle - Math.floor(limit / 2)), sentence.length - limit);
  return sentence.slice(start, start + limit);
}

type ExerciseDraft = Pick<
  ExamQuestion,
  "kind" | "stem" | "options" | "expectedAnswer" | "wholeAnswer" | "answerInCode" | "isCloze" | "clozeContext" | "notes"
>;

/** An exercise card as its questions: one per checklist or typed answer, one per blank. */
function exerciseQuestions(
  card: Flashcard,
  exercise: Extract<ExamBodyClassification, { kind: "exercise" }>,
  typedGrading: TypedGradingMode,
  showClozeContext: boolean
): { questions: ExamQuestion[]; skip?: ExamSkipReason } {
  const own: ExamMaterial = { key: `card:${card.id}`, heading: card.front, body: exercise.shared };
  const drafts: ExerciseDraft[] = [];
  let tooLong = false;
  for (const item of exercise.items) {
    const typed = { kind: "type-in" as const, options: null, notes: item.notes };
    if (item.kind === "choice") {
      drafts.push({ kind: "multiple-choice", stem: item.stem, options: item.options, expectedAnswer: null, wholeAnswer: null, isCloze: false, clozeContext: null, notes: item.notes });
    } else if (item.kind === "typed") {
      const answer = examExpectedAnswer(item.answer, null, typedGrading);
      if (expectedAnswerFits(answer, typedGrading)) {
        drafts.push({ ...typed, stem: item.stem, expectedAnswer: answer, wholeAnswer: wholeAnswerOf(item.answer, null), isCloze: false, clozeContext: null });
      } else {
        tooLong = true;
      }
    } else {
      for (const deletion of scanClozeDeletions(item.text)) {
        const answer = examExpectedAnswer(item.text, deletion.text, typedGrading);
        if (!expectedAnswerFits(answer, typedGrading)) {
          tooLong = true;
          continue;
        }
        drafts.push({
          ...typed,
          stem: item.stem,
          expectedAnswer: answer,
          wholeAnswer: wholeAnswerOf(item.text, deletion.text),
          answerInCode: deletion.inCode,
          isCloze: true,
          clozeContext: buildClozeContext(item.text, deletion.order, showClozeContext),
        });
      }
    }
  }
  const last = drafts.length - 1;
  const questions = drafts.map((draft, index) => ({
    ...draft,
    card,
    key: `${card.id}#${index}`,
    displayOrder: null,
    // The exercise's own note follows its last question.
    notes: index === last ? [draft.notes, card.notes].filter((n) => n.trim() !== "").join("\n\n") : draft.notes,
    exerciseKey: own.key,
    material: own,
  }));
  return tooLong ? { questions, skip: "answer-too-long" } : { questions };
}

function buildQuestions(
  card: Flashcard,
  typedGrading: TypedGradingMode,
  showClozeContext: boolean
): { questions: ExamQuestion[]; skip?: ExamSkipReason } {
  const base = {
    card,
    key: card.id,
    displayOrder: null,
    notes: card.notes,
    exerciseKey: null,
    material: null,
  };
  if (card.type === "multiple-choice") {
    const classified = classifyExamBody(card.back);
    if (classified.kind === "exercise") {
      return exerciseQuestions(card, classified, typedGrading, showClozeContext);
    }
    if (classified.kind !== "mcq") return { questions: [], skip: "invalid-question" };
    return {
      questions: [{
        ...base,
        kind: "multiple-choice",
        stem: classified.stem ? `${card.front}\n\n${classified.stem}` : card.front,
        options: classified.options,
        expectedAnswer: null,
        wholeAnswer: null,
        isCloze: false,
        clozeContext: null,
      }],
    };
  }

  if (
    card.type === "header-paragraph" ||
    card.type === "table" ||
    card.type === "cloze"
  ) {
    // A body that classifies as a question under this deck belongs to the
    // multiple-choice rule; as a type-in it would grade against option text.
    if (
      card.type === "header-paragraph" &&
      classifyExamBody(card.back).kind !== "plain"
    ) {
      return { questions: [], skip: "invalid-question" };
    }
    const isCloze = card.type === "cloze";
    // A cloze written in the front has no back; the front is the sentence to blank.
    const frontCloze = isCloze && card.back.trim() === "";
    const answer = examExpectedAnswer(card.back, isCloze ? card.clozeText : null, typedGrading);
    if (!expectedAnswerFits(answer, typedGrading)) return { questions: [], skip: "answer-too-long" };
    return {
      questions: [{
        ...base,
        kind: "type-in",
        stem: frontCloze ? "" : card.front,
        options: null,
        expectedAnswer: answer,
        wholeAnswer: wholeAnswerOf(card.back, isCloze ? card.clozeText : null),
        answerInCode: isCloze && isCodeCloze(card.back, card.clozeText),
        isCloze,
        clozeContext: isCloze
          ? buildClozeContext(
              frontCloze ? card.front : card.back,
              card.clozeOrder ?? 0,
              showClozeContext
            )
          : null,
      }],
    };
  }

  return { questions: [], skip: "unsupported-type" };
}

/** The question as text: its stem, or for a front cloze the sentence with a visible blank. */
export function examQuestionText(question: Pick<ExamQuestion, "stem" | "clozeContext">): string {
  if (question.stem.trim() !== "" || !question.clozeContext) return question.stem;
  return question.clozeContext.split(EXAM_TARGET_BLANK).join(EXAM_TEXT_BLANK);
}

/** Filter a gathered selection down to exam-eligible questions. */
export function buildExamPool(
  cards: Flashcard[],
  examEnabledByDeckId: ReadonlyMap<string, boolean>,
  typedGrading: TypedGradingMode,
  showClozeContext = true
): ExamPool {
  const eligible: ExamQuestion[] = [];
  const skipped: ExamPool["skipped"] = [];
  for (const card of cards) {
    if (examEnabledByDeckId.get(card.deckId) !== true) {
      skipped.push({ card, reason: "not-exam-deck" });
      continue;
    }
    const built = buildQuestions(card, typedGrading, showClozeContext);
    eligible.push(...built.questions);
    if (built.skip) skipped.push({ card, reason: built.skip });
  }
  return { eligible, skipped };
}

/** The pool a setup screen opens with, and the grading it was built for. */
export interface ExamSetupPool extends ExamPool {
  typedGrading: TypedGradingMode;
  /** The chosen grading had nothing to ask because its typed answers are too long to check. */
  needsSelfGrading: boolean;
}

/** The pool under the chosen grading, or the self-graded pool when long answers leave it empty. */
export function buildExamSetupPool(
  cards: Flashcard[],
  examEnabledByDeckId: ReadonlyMap<string, boolean>,
  typedGrading: TypedGradingMode,
  showClozeContext = true
): ExamSetupPool {
  const pool = buildExamPool(cards, examEnabledByDeckId, typedGrading, showClozeContext);
  const tooLong = pool.skipped.some((skip) => skip.reason === "answer-too-long");
  if (pool.eligible.length === 0 && tooLong) {
    const self = buildExamPool(cards, examEnabledByDeckId, "self", showClozeContext);
    if (self.eligible.length > 0) return { ...self, typedGrading: "self", needsSelfGrading: true };
  }
  return { ...pool, typedGrading, needsSelfGrading: false };
}

function inPoolOrder<T>(pool: readonly T[], picked: readonly T[]): T[] {
  const chosen = new Set(picked);
  return pool.filter((item) => chosen.has(item));
}

/** The pool as drawable units: an exercise's questions together, every other question alone. */
export function examUnits(pool: readonly ExamQuestion[]): ExamQuestion[][] {
  const units: ExamQuestion[][] = [];
  const byKey = new Map<string, ExamQuestion[]>();
  for (const question of pool) {
    const unit = question.exerciseKey === null ? undefined : byKey.get(question.exerciseKey);
    if (unit) {
      unit.push(question);
      continue;
    }
    const created = [question];
    if (question.exerciseKey !== null) byKey.set(question.exerciseKey, created);
    units.push(created);
  }
  return units;
}

/**
 * Whole units, at random or in order, until `limit` questions are reached;
 * the last unit may run over. Picked units keep the pool's order.
 */
export function sampleExamUnits(
  units: readonly ExamQuestion[][],
  limit: number,
  random: boolean,
  rng: () => number = Math.random
): ExamQuestion[][] {
  const candidates = random ? shuffleInPlace([...units], rng) : [...units];
  const picked: ExamQuestion[][] = [];
  let total = 0;
  for (const unit of candidates) {
    if (total >= limit) break;
    picked.push(unit);
    total += unit.length;
  }
  return inPoolOrder(units, picked);
}

function withDisplayOrder(
  questions: ExamQuestion[],
  settings: ExamSettings,
  rng: () => number
): ExamQuestion[] {
  return questions.map((q) => ({
    ...q,
    displayOrder:
      q.options === null
        ? null
        : settings.shuffleOptions
          ? shuffleInPlace(q.options.map((_o, i) => i), rng)
          : q.options.map((_o, i) => i),
  }));
}

/** Draw and order the attempt's questions per the settings. */
export function drawExamQuestions(
  pool: ExamQuestion[],
  settings: ExamSettings,
  rng: () => number = Math.random
): ExamQuestion[] {
  const count =
    settings.questionCount > 0
      ? Math.min(settings.questionCount, pool.length)
      : pool.length;
  const units = examUnits(pool);
  if (units.some((unit) => unit.length > 1)) {
    let drawn = sampleExamUnits(units, count, settings.selectionMode === "random" && count < pool.length, rng);
    if (settings.shuffleQuestions) drawn = shuffleInPlace([...drawn], rng);
    return withDisplayOrder(drawn.flat(), settings, rng);
  }
  // Random selection picks which questions; only the shuffle setting decides
  // their order, so with it off they keep the note's order.
  let drawn =
    settings.selectionMode === "random" && count < pool.length
      ? inPoolOrder(pool, sampleWithoutReplacement(pool, count, rng))
      : pool.slice(0, count);
  if (settings.shuffleQuestions) drawn = shuffleInPlace([...drawn], rng);
  return withDisplayOrder(drawn, settings, rng);
}

/** An attempt's questions as the screens show them: one entry per exercise or lone question. */
export interface ExamExercise {
  key: string;
  /** Indices into the attempt's questions, in order. */
  indices: number[];
  /** The exercise's title and text; null for a lone question. */
  material: ExamMaterial | null;
}

/** Group consecutive questions of the same exercise. */
export function groupExamExercises(questions: readonly ExamQuestion[]): ExamExercise[] {
  const exercises: ExamExercise[] = [];
  questions.forEach((question, index) => {
    const last = exercises[exercises.length - 1];
    if (question.exerciseKey !== null && last?.key === question.exerciseKey) {
      last.indices.push(index);
      return;
    }
    exercises.push({
      key: question.exerciseKey ?? `question:${question.key}`,
      indices: [index],
      material: question.material,
    });
  });
  return exercises;
}

export class ExamAttempt {
  readonly id: string;
  readonly questions: ReadonlyArray<ExamQuestion>;
  readonly settings: ExamSettings;
  currentIndex = 0;

  private readonly deckKey: string;
  private readonly deckKind: ExamDeckKind;
  private readonly now: () => Date;
  private readonly startedAt: Date;
  private readonly answers = new Map<number, ExamGivenAnswer>();
  private readonly locked = new Map<number, ExamQuestionOutcome>();
  /** Meaning verdicts, bound to the answer they judged; `correct` is null where the check was unsure. */
  private readonly judgements = new Map<number, ExamJudgeRemarks & { answer: string; correct: boolean | null }>();
  private readonly screenTimeMs = new Map<number, number>();

  constructor(input: {
    questions: ExamQuestion[];
    settings: ExamSettings;
    deckKey: string;
    deckKind: ExamDeckKind;
    now?: () => Date;
  }) {
    this.questions = input.questions;
    this.settings = input.settings;
    this.deckKey = input.deckKey;
    this.deckKind = input.deckKind;
    this.now = input.now ?? ((): Date => new Date());
    this.startedAt = this.now();
    this.id = `exam_${this.startedAt.getTime()}_${Math.random()
      .toString(36)
      .substring(2, 11)}`;
  }

  goTo(i: number): void {
    if (i >= 0 && i < this.questions.length) this.currentIndex = i;
  }

  next(): void {
    this.goTo(this.currentIndex + 1);
  }

  previous(): void {
    this.goTo(this.currentIndex - 1);
  }

  /** No-op once the question is locked (immediate feedback mode). */
  setAnswer(i: number, given: ExamGivenAnswer): void {
    if (this.locked.has(i)) return;
    this.answers.set(i, given);
  }

  getAnswer(i: number): ExamGivenAnswer | null {
    return this.answers.get(i) ?? null;
  }

  setSelfVerdict(i: number, correct: boolean): void {
    if (this.locked.has(i)) return;
    const given = this.answers.get(i);
    if (given && given.kind !== "options") {
      this.answers.set(i, { ...given, selfVerdict: correct });
    }
  }

  isAnswered(i: number): boolean {
    const given = this.answers.get(i);
    if (!given) return false;
    if (given.kind === "options") return given.selected.length > 0;
    if (given.kind === "picture") return true;
    return given.text.trim() !== "" || given.selfVerdict !== null;
  }

  isLocked(i: number): boolean {
    return this.locked.has(i);
  }

  getOutcome(i: number): ExamQuestionOutcome | null {
    return this.locked.get(i) ?? null;
  }

  /** Immediate feedback mode: grade and freeze one question. */
  lockAnswer(i: number): ExamQuestionOutcome {
    const existing = this.locked.get(i);
    if (existing) return existing;
    const outcome = this.grade(i);
    this.locked.set(i, outcome);
    return outcome;
  }

  addScreenTime(i: number, ms: number): void {
    this.screenTimeMs.set(i, (this.screenTimeMs.get(i) ?? 0) + ms);
  }

  unansweredCount(): number {
    let count = 0;
    for (let i = 0; i < this.questions.length; i++) {
      if (!this.isAnswered(i)) count++;
    }
    return count;
  }

  /** A typed answer settled without judging: empty, a close match, or a stated value. */
  private localVerdict(i: number): { correct: boolean; method: ExamGradingMethod } | null {
    const question = this.questions[i];
    const given = this.answers.get(i);
    if (given?.kind === "picture") return null;
    const text = given?.kind === "typed" ? given.text : "";
    const expected = question.expectedAnswer ?? "";
    return localMeaningVerdict(text, expected);
  }

  /** The answer as the backend is sent it, which a verdict is tied to. */
  private judgedAnswer(i: number): string | null {
    const given = this.answers.get(i);
    if (given?.kind === "typed") return given.text.slice(0, MAX_EXAM_ANSWER_LENGTH);
    return given?.kind === "picture" ? given.image.dataBase64 : null;
  }

  private judgementFor(i: number): (ExamJudgeRemarks & { correct: boolean | null }) | null {
    const judged = this.judgements.get(i);
    return judged && judged.answer === this.judgedAnswer(i) ? judged : null;
  }

  private judgedCorrect(i: number): boolean | null {
    return this.judgementFor(i)?.correct ?? null;
  }

  /** Answers under meaning grading that still need the backend's verdict. */
  pendingJudgements(indices?: readonly number[]): ExamJudgeItem[] {
    if (this.settings.typedGrading !== "meaning") return [];
    const items: ExamJudgeItem[] = [];
    for (const i of indices ?? this.questions.map((_q, index) => index)) {
      const question = this.questions[i];
      const given = this.answers.get(i);
      if (!question || question.kind !== "type-in" || this.locked.has(i)) continue;
      if (!given || given.kind === "options" || given.selfVerdict !== null) continue;
      if (this.localVerdict(i) !== null || this.judgedCorrect(i) !== null) continue;
      const item = { id: String(i), ...this.judgePayload(question) };
      if (given.kind === "typed") {
        items.push({ ...item, given: given.text.slice(0, MAX_EXAM_ANSWER_LENGTH) });
      } else if (given.image.dataBase64) {
        items.push({ ...item, given: "", image: { mimeType: given.image.mimeType, dataBase64: given.image.dataBase64 } });
      }
    }
    return items;
  }

  private judgePayload(question: ExamQuestion): { prompt: string; expected: string; context?: string } {
    const expected = (question.expectedAnswer ?? "").slice(0, JUDGE_LIMITS.expected);
    if (question.isCloze && question.clozeContext) {
      const blank = "[____]";
      const sentence = `${question.stem}\n\n${question.clozeContext.split(EXAM_TARGET_BLANK).join(blank)}`.trim();
      return { prompt: cutAroundBlank(sentence, blank, JUDGE_LIMITS.prompt), expected };
    }
    const context = question.material?.body.trim().slice(0, JUDGE_LIMITS.context);
    return { prompt: question.stem.slice(0, JUDGE_LIMITS.prompt), expected, ...(context ? { context } : {}) };
  }

  /** Record the verdict (null: unsure) and remarks for the text or picture data that was judged; ignored once the answer changed. */
  applyJudgement(i: number, answer: string, correct: boolean | null, remarks: ExamJudgeRemarks = {}): void {
    if (this.locked.has(i) || this.judgedAnswer(i) !== answer) return;
    this.judgements.set(i, { ...remarks, answer, correct });
  }

  /** Whether the student must grade this answer themselves. */
  needsSelfVerdict(i: number): boolean {
    const question = this.questions[i];
    const given = this.answers.get(i);
    if (!question || question.kind !== "type-in" || !given || given.kind === "options") return false;
    if (this.locked.has(i) || given.selfVerdict !== null) return false;
    if (this.settings.typedGrading === "self") return true;
    if (this.settings.typedGrading !== "meaning") return false;
    return this.localVerdict(i) === null && this.judgedCorrect(i) === null;
  }

  private grade(i: number): ExamQuestionOutcome {
    const question = this.questions[i];
    const given = this.answers.get(i);

    if (question.kind === "multiple-choice") {
      const options = question.options ?? [];
      const correctIndices = options
        .map((option, index) => (option.correct ? index : -1))
        .filter((index) => index >= 0);
      const selected = given?.kind === "options" ? given.selected : [];
      return {
        index: i,
        isCorrect: selected.length > 0 && indexSetsEqual(selected, correctIndices),
        gradingMethod: "options",
        correctAnswerText: correctIndices.map((index) => options[index].text).join("\n"),
        givenAnswerText: selected.map((index) => options[index]?.text ?? "").join("\n"),
      };
    }

    const expected = question.expectedAnswer ?? "";
    const typedText = given?.kind === "typed" ? given.text : "";
    const selfVerdict = given && given.kind !== "options" ? given.selfVerdict : null;
    const judgement = this.judgementFor(i);
    const mode = this.settings.typedGrading;
    let isCorrect: boolean;
    let gradingMethod: ExamGradingMethod;
    if (mode === "self") {
      gradingMethod = "self";
      isCorrect = selfVerdict === true;
    } else if (mode === "meaning") {
      const local = this.localVerdict(i);
      const judged = judgement?.correct ?? null;
      if (local) {
        gradingMethod = local.method;
        isCorrect = local.correct;
      } else if (judged !== null) {
        gradingMethod = "meaning";
        isCorrect = judged;
      } else if (selfVerdict !== null) {
        gradingMethod = "self";
        isCorrect = selfVerdict;
      } else {
        gradingMethod = "meaning";
        isCorrect = false;
      }
    } else {
      gradingMethod = mode;
      isCorrect = typedText.trim() !== "" && isTypedAnswerCorrect(typedText, expected, mode);
    }
    return {
      index: i,
      isCorrect,
      gradingMethod,
      correctAnswerText: mode === "self" ? (question.wholeAnswer ?? expected) : expected,
      givenAnswerText: given?.kind === "picture" ? (judgement?.read ?? given.label) : typedText,
      ...(judgement?.note && gradingMethod === "meaning" && !isCorrect ? { note: judgement.note } : {}),
      ...(given?.kind === "picture" ? { image: given.image, read: !!judgement?.read } : {}),
    };
  }

  /** Grade everything (unanswered → incorrect) and build the persisted rows. */
  finish(): {
    session: Omit<ExamSession, "created">;
    answers: Array<Omit<ExamAnswer, "id" | "sessionId" | "created">>;
    outcomes: ExamQuestionOutcome[];
  } {
    const endedAt = this.now();
    const outcomes = this.questions.map((_q, i) => this.locked.get(i) ?? this.grade(i));
    const correctCount = outcomes.filter((o) => o.isCorrect).length;
    const questionCount = this.questions.length;
    const scorePct =
      questionCount === 0 ? 0 : Math.round((correctCount / questionCount) * 1000) / 10;

    const answers = outcomes.map((outcome, i) => ({
      flashcardId: this.questions[i].card.id,
      ordinal: i,
      questionType: this.questions[i].kind,
      gradingMethod: outcome.gradingMethod,
      prompt: truncatePrompt(examQuestionText(this.questions[i])),
      correctAnswer: outcome.correctAnswerText,
      givenAnswer: outcome.givenAnswerText,
      isCorrect: outcome.isCorrect,
      timeMs: this.screenTimeMs.get(i) ?? null,
    }));

    return {
      session: {
        id: this.id,
        deckKey: this.deckKey,
        deckKind: this.deckKind,
        startedAt: this.startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        configJson: JSON.stringify(this.settings),
        questionCount,
        correctCount,
        scorePct,
        passed: scorePct >= this.settings.passScorePct,
        durationMs: Math.max(0, endedAt.getTime() - this.startedAt.getTime()),
      },
      answers,
      outcomes,
    };
  }
}
