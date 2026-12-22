import type { RubricCode, RubricVerdict } from "../services/ai/critique-prompt";
import type { CardOrigin } from "../services/ai/fixes";
import { DEFAULT_FSRS_PARAMETERS } from "../algorithm/fsrs-weights";
import type { FSRSProfile } from "../algorithm/fsrs-weights";
export type { FSRSProfile };

export type ReviewOrder = "due-date" | "random";
/** The order new cards are introduced in: where they sit in the note, when they were added, or shuffled. */
export type NewCardOrder = "note" | "created" | "random";
export const NEW_CARD_ORDERS: readonly NewCardOrder[] = ["note", "created", "random"];

/** A stored value as a new-card order; anything unknown reads as the order added. */
export function parseNewCardOrder(value: string | null | undefined): NewCardOrder {
  return value === "note" || value === "random" ? value : "created";
}

export type ClozeShowContext = "open" | "hidden";

/** "meaning" asks the backend whether a typed answer means the same; unsure answers fall back to self-grading. */
export type TypedGradingMode = "exact" | "tolerant" | "self" | "meaning";
export type ExamFeedbackTiming = "end" | "immediate";
export type ExamSelectionMode = "random" | "sequential";
export type ExamOptionLabels = "letters" | "numbers";

// Per-profile exam session defaults, stored as JSON in deckprofiles.exam_settings
// and snapshotted into exam_sessions.config_json at attempt time.
export interface ExamSettings {
  questionCount: number; // 0 = all eligible
  timeLimitMinutes: number; // 0 = no limit
  passScorePct: number;
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  feedbackTiming: ExamFeedbackTiming;
  selectionMode: ExamSelectionMode;
  typedGrading: TypedGradingMode;
  optionLabels: ExamOptionLabels;
}

export const DEFAULT_EXAM_SETTINGS: ExamSettings = {
  questionCount: 0,
  timeLimitMinutes: 0,
  passScorePct: 60,
  shuffleQuestions: true,
  shuffleOptions: true,
  feedbackTiming: "end",
  selectionMode: "random",
  typedGrading: "tolerant",
  optionLabels: "letters",
};

const examNumber = (v: number | undefined, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
const examBoolean = (v: boolean | undefined, fallback: boolean): boolean =>
  typeof v === "boolean" ? v : fallback;
const examChoice = <T extends string>(
  v: T | undefined,
  values: readonly T[],
  fallback: T
): T => (typeof v === "string" && values.includes(v) ? v : fallback);

/** Parse a stored exam settings JSON string, merging valid fields onto defaults. */
export function parseExamSettings(json: string | null | undefined): ExamSettings {
  const d = DEFAULT_EXAM_SETTINGS;
  if (typeof json !== "string" || json.trim() === "") return { ...d };
  try {
    const raw = JSON.parse(json) as Partial<ExamSettings> | null;
    if (raw === null || typeof raw !== "object") return { ...d };
    return {
      questionCount: examNumber(raw.questionCount, d.questionCount),
      timeLimitMinutes: examNumber(raw.timeLimitMinutes, d.timeLimitMinutes),
      passScorePct: examNumber(raw.passScorePct, d.passScorePct),
      shuffleQuestions: examBoolean(raw.shuffleQuestions, d.shuffleQuestions),
      shuffleOptions: examBoolean(raw.shuffleOptions, d.shuffleOptions),
      feedbackTiming: examChoice(raw.feedbackTiming, ["end", "immediate"], d.feedbackTiming),
      selectionMode: examChoice(raw.selectionMode, ["random", "sequential"], d.selectionMode),
      typedGrading: examChoice(raw.typedGrading, ["exact", "tolerant", "self", "meaning"], d.typedGrading),
      optionLabels: examChoice(raw.optionLabels, ["letters", "numbers"], d.optionLabels),
    };
  } catch {
    return { ...d };
  }
}

export interface DeckProfile {
  id: string;
  name: string;

  hasNewCardsLimitEnabled: boolean;
  newCardsPerDay: number;
  hasReviewCardsLimitEnabled: boolean;
  reviewCardsPerDay: number;

  headerLevel: number;
  // Additional header levels (1-6) parsed as card fronts alongside the primary
  // headerLevel. Empty by default; ignored in title mode (headerLevel === 0).
  // Optional so existing profile literals/fixtures don't need updating — the DB
  // layer always populates it (defaulting to []).
  extraHeaderLevels?: number[];

  reviewOrder: ReviewOrder;
  // Optional so existing profile literals/fixtures don't need updating; absent reads as "created".
  newCardOrder?: NewCardOrder;

  learningSteps: string;
  relearningSteps: string;

  fsrs: {
    requestRetention: number;
    profile: FSRSProfile;
  };

  clozeEnabled: boolean;
  clozeShowContext: ClozeShowContext;
  // Clozes on one line are hidden, revealed and rated together; each stays its own card.
  clozeGroupByLine?: boolean;
  // `Question::Answer` lines become cards; the delimiters are global parsing settings.
  inlineCardsEnabled?: boolean;
  // In a tag, package or whole-vault review, the decks on this profile share one daily allowance.
  groupDailyLimits?: boolean;
  // After an answer, the note's other cards due today are buried until the next study day.
  buryRelatedCards?: boolean;

  // Exam decks: examEnabled gates the task-list question rule (and exam entry
  // points); examSettings holds session defaults. Optional so existing profile
  // literals/fixtures don't need updating — the DB layer always populates them.
  examEnabled?: boolean;
  examSettings?: ExamSettings;

  // Read-aloud voice for the review play button. ttsVoice is a platform voice
  // identifier (voiceURI); ttsLang is a BCP-47 fallback used to pick a voice
  // when the exact ttsVoice is unavailable on the current device. Optional so
  // existing profile literals/fixtures don't need updating.
  ttsVoice?: string;
  ttsRate?: number;
  ttsLang?: string;

  isDefault: boolean;
  created: string;
  modified: string;
}

export const DEFAULT_PROFILE_ID = 'profile_default';
export const HEADER_LEVEL_TITLE = 0;

// Preinstalled profiles shipped with the database (seeded in schemas.ts):
// one per header level plus a title-mode profile for whole-note reviews.
export const REVIEW_PROFILE_ID = 'profile_sr_review';
export const REVIEW_PROFILE_NAME = 'Review notes';
export const EXAMS_PROFILE_ID = 'profile_exams';
export const EXAMS_PROFILE_NAME = 'Exams';
export const PRESET_HEADING_LEVELS = [1, 2, 3, 4, 5, 6] as const;
export function headingProfileId(level: number): string {
  return `profile_heading_${level}`;
}
export function headingProfileName(level: number): string {
  return `Heading ${level}`;
}

/**
 * Resolve the set of header levels parsed as card fronts for a profile/config.
 * Title mode (primary level 0) parses the whole note and ignores extras.
 * Otherwise the primary level plus any valid (1-6) extras, deduped.
 */
export function parseHeaderLevels(
  cfg: { headerLevel: number; extraHeaderLevels?: number[] }
): number[] {
  if (cfg.headerLevel === 0) return [0];
  const extras = (cfg.extraHeaderLevels ?? []).filter((l) => l >= 1 && l <= 6);
  return Array.from(new Set([cfg.headerLevel, ...extras]));
}

export const DEFAULT_DECK_PROFILE: Omit<DeckProfile, 'id' | 'created' | 'modified'> = {
  name: 'DEFAULT',
  hasNewCardsLimitEnabled: false,
  newCardsPerDay: 20,
  hasReviewCardsLimitEnabled: false,
  reviewCardsPerDay: 100,
  headerLevel: 2,
  extraHeaderLevels: [],
  reviewOrder: "due-date",
  newCardOrder: "created",
  learningSteps: "1m",
  relearningSteps: "10m",
  fsrs: {
    requestRetention: DEFAULT_FSRS_PARAMETERS.requestRetention,
    profile: "STANDARD",
  },
  clozeEnabled: true,
  clozeShowContext: "hidden",
  clozeGroupByLine: false,
  inlineCardsEnabled: false,
  groupDailyLimits: false,
  buryRelatedCards: false,
  examEnabled: false,
  examSettings: DEFAULT_EXAM_SETTINGS,
  isDefault: true,
};

export interface ProfileTagMapping {
  id: string;
  profileId: string;
  tag: string;
  created: string;
}

export interface Deck {
  id: string;
  name: string;
  filepath: string;
  tag: string;
  lastReviewed: string | null;
  profileId: string;
  created: string;
  modified: string;
  // Frontmatter tags of the deck file, used for file-level (Tier 2) template
  // binding. Undefined for decks synced before this column existed.
  fileTags?: string[];
  /** When the deck was archived; null or absent while it is studied. */
  archivedAt?: string | null;
}

/** Render engine for one template face. */
export type TemplateFaceType = "md" | "html";

/**
 * A cached card template, synced from a markdown file in the template folder.
 * Bound to flashcards by tag at render time (deck_templates table).
 */
export interface DeckTemplate {
  id: string;
  sourceFile: string;
  tags: string[];
  frontTemplate: string;
  frontType: TemplateFaceType;
  backTemplate: string;
  backType: TemplateFaceType;
  notesTemplate: string | null;
  notesType: TemplateFaceType | null;
  created: string;
  modified: string;
}

/**
 * Raw table-row data captured for a flashcard so its bound template can be
 * merged at render time. Tags used for binding come from the header(s)
 * containing the table (the card's `tags`), not from the row itself.
 */
export interface TemplateRow {
  headers: string[];
  cells: string[];
}

export interface DeckWithProfile extends Deck {
  profile: DeckProfile;
}

export function deckWithProfile(deck: Deck, profile: DeckProfile): DeckWithProfile {
  return {
    ...deck,
    profile,
  };
}

export interface DeckGroup {
  type: 'group';
  tag: string;
  name: string;
  deckIds: string[];
  profile: DeckProfile;
  /** Each deck keeps its own daily limits instead of taking the group profile's. */
  deckLimits?: boolean;
  lastReviewed: string | null;
  created: string;
  modified: string;
}

export interface FileDeck extends DeckWithProfile {
  type: 'file';
}

export type CustomDeckType = 'manual' | 'filter';

export type FilterOperator =
  | "equals" | "not_equals"
  | "contains" | "not_contains"
  | "greater_than" | "less_than"
  | "before" | "after"
  | "is_due" | "is_new"
  | "in";

export type FilterField =
  | "deckId" | "deckTag" | "type" | "sourceFile" | "breadcrumb" | "tags"
  | "state" | "dueDate" | "difficulty" | "stability"
  | "interval" | "repetitions" | "lapses"
  | "lastReviewed" | "created"
  | "isLeech" | "isDense"
  | "isSuspended" | "isBuried";

export interface FilterRule {
  field: FilterField;
  operator: FilterOperator;
  value: string;
}

export type FilterLogic = "AND" | "OR";

export interface FilterDefinition {
  version: 1;
  logic: FilterLogic;
  rules: FilterRule[];
}

export interface CustomDeck {
  id: string;
  name: string;
  deckType: CustomDeckType;
  filterDefinition: string | null;
  lastReviewed: string | null;
  created: string;
  modified: string;
}

export interface CustomDeckCard {
  id: string;
  customDeckId: string;
  flashcardId: string;
  created: string;
}

export interface CustomDeckGroup {
  type: 'custom';
  id: string;
  name: string;
  deckType: CustomDeckType;
  filterDefinition: string | null;
  flashcardIds: string[];
  lastReviewed: string | null;
  created: string;
  modified: string;
}

export type DeckOrGroup = FileDeck | DeckGroup | CustomDeckGroup;

export function isDeckGroup(item: DeckOrGroup): item is DeckGroup {
  return item.type === 'group';
}

export function isFileDeck(item: DeckOrGroup): item is FileDeck {
  return item.type === 'file';
}

export function isCustomDeck(item: DeckOrGroup): item is CustomDeckGroup {
  return item.type === 'custom';
}

export type FlashcardState = "new" | "review";

export type FlashcardType =
  | "header-paragraph"
  | "table"
  | "cloze"
  | "image-occlusion"
  | "image-occlusion-v2"
  | "spatial"
  | "multiple-choice";

export interface Flashcard {
  id: string;
  deckId: string;
  front: string;
  back: string;
  type: FlashcardType;
  sourceFile: string;
  contentHash: string; // Hash of back content only (front is used for ID)
  breadcrumb: string; // Header hierarchy context (e.g., "Chapter 1 > Section 2")
  notes: string; // Optional notes from third table column
  tags: string[]; // Tags inherited from header (e.g. "## Heading #math #science")
  hint: string; // Optional hint shown on the front (canvas spatial cards use edge label)
  clozeText: string | null; // The specific cloze text for this card (without == delimiters)
  clozeOrder: number | null; // Ordinal position of this cloze within the back content
  // Canvas-only: id of the source canvas text node. NULL/undefined for markdown cards.
  // Optional so existing test fixtures and pre-canvas call sites don't break.
  sourceNodeId?: string | null;
  // Canvas spatial cards only: id of the canvas edge this card was generated from.
  edgeId?: string | null;

  // Table rows capture their headers/cells/row-tags so a tag-bound template can
  // be merged at render time. Null for non-table cards.
  templateRow?: TemplateRow | null;

  // Anchor binding key currently present in the source file; null until the
  // card is stamped (the durable record lives in anchor_bindings).
  anchor?: string | null;

  state: FlashcardState;
  dueDate: string;
  interval: number; // in minutes
  repetitions: number;
  difficulty: number; // FSRS difficulty value (1-10)
  stability: number; // FSRS stability value
  lapses: number; // Number of times card was forgotten
  lastReviewed: string | null; // Last review date
  // Card-state overlays. Both are nullable; default NULL means "not suspended"
  // and "not buried". `suspendedAt` is a deliberate user assertion (indefinite
  // freeze) — preserved across deck-resets. `buriedUntil` is a wall-clock
  // expiry (typically next-day rollover) and auto-clears via scheduler WHERE
  // clauses comparing against now.
  suspendedAt: string | null;
  buriedUntil: string | null;
  /** Tags put on the card itself, beside its note's `tags`; filled in only where cards are listed. */
  ownTags?: string[];
  created: string;
  modified: string;
}

// Durable per-card suspend/bury record backing the flashcards cache columns.
export interface CardStateOverlay {
  flashcardId: string;
  suspendedAt: string | null;
  buriedUntil: string | null;
  modified: string;
}

export interface ReviewSession {
  id: string;
  deckId: string;
  startedAt: string; // ISO datetime
  endedAt: string | null; // ISO datetime when user closes session, can be null
  goalTotal: number; // COUNT(dueAt <= now) at session start; if limits defined take Top LimitAmount
  doneUnique: number; // unique number of cards seen
}

export type CramRating = "again" | "good";

export type CramDeckKind = "file" | "group" | "custom";
export type ExamDeckKind = CramDeckKind;
export type ExamQuestionType = "multiple-choice" | "type-in";
export type ExamGradingMethod = "options" | "exact" | "tolerant" | "self" | "meaning" | "numeric";

/**
 * A completed exam attempt. Append-only and immutable: only ended attempts
 * are ever persisted (the session row is the commit marker for its answers),
 * so merging is a union by id.
 */
export interface ExamSession {
  id: string;
  deckKey: string; // FileDeck.id | DeckGroup.tag | CustomDeckGroup.id
  deckKind: ExamDeckKind;
  startedAt: string;
  endedAt: string;
  configJson: string; // ExamSettings snapshot at attempt time
  questionCount: number;
  correctCount: number;
  scorePct: number;
  passed: boolean;
  durationMs: number;
  created: string;
}

/**
 * One answered (or unanswered — givenAnswer "") question of an attempt.
 * Answer fields are display snapshots; grading happens by option index in
 * memory before persistence. flashcardId keys on the immutable card id and
 * deliberately has no FK — exam history outlives card deletion.
 */
export interface ExamAnswer {
  id: string; // `${sessionId}:${ordinal}`
  sessionId: string;
  flashcardId: string;
  ordinal: number;
  questionType: ExamQuestionType;
  gradingMethod: ExamGradingMethod;
  prompt: string; // truncated snapshot
  correctAnswer: string;
  givenAnswer: string;
  isCorrect: boolean;
  timeMs: number | null;
  created: string;
}

/**
 * A cram (drill) run over a deck. Cram scheduling is isolated from real FSRS
 * state — it writes no review_logs and never mutates flashcards. Per-card
 * temporary state lives in CramCard rows tied to this session.
 */
export interface CramSession {
  id: string;
  deckKey: string; // FileDeck.id | DeckGroup.tag | CustomDeckGroup.id
  deckKind: CramDeckKind;
  startedAt: string;
  endedAt: string | null;
  goalTotal: number; // number of cards enrolled
  graduatedCount: number; // cards that reached a >= 1 day interval
  created: string;
  modified: string;
}

/**
 * Ephemeral per-card scheduling state within a cram session. Seeded fresh
 * ("drill from scratch") and advanced only by cram ratings; a card graduates
 * (leaves the queue) once temp_interval reaches >= 1 day.
 */
export interface CramCard {
  id: string; // `${sessionId}:${flashcardId}`
  sessionId: string;
  flashcardId: string;
  tempState: FlashcardState;
  tempStability: number;
  tempDifficulty: number;
  tempInterval: number; // in minutes
  tempDueAt: string; // next in-session show time
  reps: number;
  graduatedAt: string | null; // set once tempInterval >= 1440
  created: string;
  modified: string;
}

export interface ReviewLog {
  id: string;
  flashcardId: string;
  sessionId?: string; // Reference to review session (no cascade delete)

  // Timestamps
  lastReviewedAt: string; // before this review
  shownAt?: string; // when card was shown (optional)
  reviewedAt: string; // when rating was recorded

  // Rating
  rating: 1 | 2 | 3 | 4; // Again=1, Hard=2, Good=3, Easy=4
  ratingLabel: "again" | "hard" | "good" | "easy";
  timeElapsedMs?: number; // if not deriving from shownAt

  // Pre-state (for exact reconstruction)
  oldState: "new" | "review";
  oldRepetitions: number;
  oldLapses: number;
  oldStability: number;
  oldDifficulty: number;

  // Post-state
  newState: "new" | "review"; // will be "review" in pure FSRS
  newRepetitions: number;
  newLapses: number;
  newStability: number;
  newDifficulty: number;

  // Intervals & due times (explicit units)
  oldIntervalMinutes: number;
  newIntervalMinutes: number;
  oldDueAt: string;
  newDueAt: string;

  // Derived at review time
  elapsedDays: number; // (reviewedAt - lastReviewedAt) / 86400000
  retrievability: number; // R

  // Config snapshot (profile is a point-in-time snapshot, so it may carry legacy "INTENSIVE")
  requestRetention: number;
  profile: "INTENSIVE" | "STANDARD" | "TRAINED";
  maximumIntervalDays: number;
  minMinutes: number;
  fsrsWeightsVersion: string; // or weightsHash
  schedulerVersion: string;

  // Optional content/context
  noteModelId?: string;
  cardTemplateId?: string;
  contentHash?: string;
  client?: "web" | "desktop" | "mobile";

  // Trained weight set used for this review (TRAINED profile only; null for shipped weights)
  fsrsWeightSetId?: string | null;
}

/**
 * A single applied FSRS weight-optimization run. The DB keeps every set (history); the
 * active one is the newest live row by `trainedAt`.
 */
export interface FsrsWeightSet {
  id: string;
  weights: number[];
  trainedAt: string;
  reviewsTrained: number;
  cardsTrained: number;
  beforeLogLoss: number | null;
  afterLogLoss: number | null;
  steps: number;
  durationMs: number;
  weightsVersion: string;
  created: string;
  modified: string;
  deletedAt?: string | null;
}

export interface DeckStats {
  deckId: string;
  newCount: number;
  dueCount: number;
  totalCount: number;
  matureCount: number;
}

export interface AnkiExportConfig {
  noteType: string;
  tags: string[];
  ankiDeckName: string;
  separator: string;
}

export interface DatabaseSchema {
  decks: Deck;
  deckprofiles: DeckProfile;
  profile_tag_mappings: ProfileTagMapping;
  flashcards: Flashcard;
  review_logs: ReviewLog;
  review_sessions: ReviewSession;
  custom_decks: CustomDeck;
  custom_deck_cards: CustomDeckCard;
  fsrs_weight_sets: FsrsWeightSet;
}

export interface DailyStats {
  date: string;
  reviews: number;
  timeSpent: number;
  newCards: number;
  learningCards: number;
  reviewCards: number;
  correctRate: number;
}

export interface CardStats {
  new: number;
  review: number;
  mature: number;
  total: number;
}

export interface ReviewStats {
  totalReviews: number;
  totalTimeMs: number;
}

export interface AnswerButtons {
  again: number;
  hard: number;
  good: number;
  easy: number;
}

export interface IntervalData {
  interval: string;
  count: number;
}

export interface ForecastData {
  date: string;
  dueCount: number;
  count: number; // Alias for dueCount for backwards compatibility
}

export interface Statistics {
  dailyStats: DailyStats[];
  cardStats: CardStats;
  reviewStats: ReviewStats;
  answerButtons: AnswerButtons;
  retentionRate: number;
  intervals: IntervalData[];
  forecast: ForecastData[];
  averagePace: number; // Average seconds per card
  totalReviewTime: number; // Total time spent reviewing in seconds
}

/** Stability in days from which a reviewed card counts as mature. */
export const MATURE_STABILITY_DAYS = 21;

/** Lowest stability in days of each level a reviewed card can reach. */
export const MATURITY_LEVEL_DAYS = { young: 1, mature: MATURE_STABILITY_DAYS, strong: 90, mastered: 365 } as const;

export type MaturityLevel = "new" | "learning" | "young" | "mature" | "strong" | "mastered";

export const MATURITY_LEVELS: readonly MaturityLevel[] = ["new", "learning", "young", "mature", "strong", "mastered"];

/** A reviewed card's level; new cards have none yet. */
export type HeldLevel = Exclude<MaturityLevel, "new">;

export const HELD_LEVELS: readonly HeldLevel[] = ["learning", "young", "mature", "strong", "mastered"];

export function maturityLevelOf(card: Pick<Flashcard, "state" | "stability">): MaturityLevel {
  if (card.state === "new") return "new";
  const s = card.stability;
  if (s >= MATURITY_LEVEL_DAYS.mastered) return "mastered";
  if (s >= MATURITY_LEVEL_DAYS.strong) return "strong";
  if (s >= MATURITY_LEVEL_DAYS.mature) return "mature";
  if (s >= MATURITY_LEVEL_DAYS.young) return "young";
  return "learning";
}

/** A reviewed card is mature once its stability reaches MATURE_STABILITY_DAYS. */
export function isCardMature(flashcard: Pick<Flashcard, "state" | "stability">): boolean {
  return flashcard.state === "review" && flashcard.stability >= MATURE_STABILITY_DAYS;
}

/** Stabilities at which the mastery curve is exactly log(1 + days) over log(1 + a year); straight between them. */
const MASTERY_KNOTS = [0, 0.25, 0.5, 1, 1.5, 2, 3, 4, 5.5, 7, 10, 14, 21, 30, 45, 60, 90, 135, 180, 270, 365] as const;

const MASTERY_FULL_DAYS = MATURITY_LEVEL_DAYS.mastered;

const masteryAtKnot = (days: number): number => Math.log1p(days) / Math.log1p(MASTERY_FULL_DAYS);

/** How far a stability has come on the way to a year, from 0 to 1. */
export function masteryOfStability(stability: number): number {
  if (!(stability > 0)) return 0;
  if (stability >= MASTERY_FULL_DAYS) return 1;
  for (let i = 1; i < MASTERY_KNOTS.length; i++) {
    const hi = MASTERY_KNOTS[i];
    if (stability >= hi) continue;
    const lo = MASTERY_KNOTS[i - 1];
    const from = masteryAtKnot(lo);
    return from + ((masteryAtKnot(hi) - from) * (stability - lo)) / (hi - lo);
  }
  return 1;
}

/** A card's share of its deck's mastery score; a new card has none. */
export function cardMastery(card: Pick<Flashcard, "state" | "stability">): number {
  return card.state === "new" ? 0 : masteryOfStability(card.stability);
}

/** masteryOfStability as an SQL expression, since not every SQLite build has ln(). */
export function masterySql(stabilityColumn: string): string {
  const steps: string[] = [];
  for (let i = 1; i < MASTERY_KNOTS.length; i++) {
    const lo = MASTERY_KNOTS[i - 1];
    const hi = MASTERY_KNOTS[i];
    const slope = (masteryAtKnot(hi) - masteryAtKnot(lo)) / (hi - lo);
    const start = masteryAtKnot(lo) - slope * lo;
    steps.push(`WHEN ${stabilityColumn} < ${hi} THEN ${start} + ${slope} * ${stabilityColumn}`);
  }
  return `(CASE WHEN ${stabilityColumn} IS NULL OR ${stabilityColumn} <= 0 THEN 0 ${steps.join(" ")} ELSE 1 END)`;
}

/**
 * Get the card maturity type for classification
 */
export function getCardMaturityType(
  flashcard: Flashcard
): "new" | "review" | "mature" {
  if (flashcard.state === "new") {
    return "new";
  }
  return isCardMature(flashcard) ? "mature" : "review";
}

export function isCardSuspended(card: Pick<Flashcard, "suspendedAt">): boolean {
  return card.suspendedAt !== null && card.suspendedAt !== undefined;
}

export function isCardBuried(
  card: Pick<Flashcard, "buriedUntil">,
  now: Date
): boolean {
  if (!card.buriedUntil) return false;
  return card.buriedUntil > now.toISOString();
}

export function isCardAvailable(
  card: Pick<Flashcard, "suspendedAt" | "buriedUntil">,
  now: Date
): boolean {
  return !isCardSuspended(card) && !isCardBuried(card, now);
}

/* --- AI workbench -------------------------------------------------------- */

export type AiSourceKind = "pdf" | "note" | "selection" | "photos" | "deck";

/** One source in a notebook. `key` is what its cards and concepts are filed
 *  under: a PDF's hash, `note:<path>`, `photos:<id>`, or a deck's scope such as `deck:<id>`. */
export interface AiNotebookSource {
  key: string;
  kind: AiSourceKind;
  /** Vault path for a note, the file name for a PDF, a label for photos, a deck's name. */
  ref: string;
  hash: string | null;
  /** PDF chapter ids in use; empty means the whole document. */
  selectedIds: string[];
  /** Unticked sources stay in the notebook but are not read. */
  ticked: boolean;
  added: string;
}

/** What a session keeps as a notebook, beside the columns older builds read. */
export interface AiNotebook {
  /** Set when the notebook was renamed; otherwise it is named after its sources. */
  name?: string;
  sources: AiNotebookSource[];
  /** How chat answers this notebook's free questions. */
  answers?: AiNotebookAnswers;
}

/** Chat answer options as a notebook stores them; read through `chatAnswerOptions`. */
export interface AiNotebookAnswers {
  style?: string;
  length?: string;
  custom?: string;
  beyond?: boolean;
}

export type AiNotebookAmount = "fewer" | "standard" | "more";

/** Questions that stand alone, or short cases each shared by a few questions. */
export type AiQuestionStyle = "single" | "scenario";

export interface AiQuestionSection {
  id: string;
  title: string;
  startPage: number;
  endPage: number;
  count: number;
}

/** A Studio action as the turn log stores it. The model's instruction is built
 *  from it when it runs and never stored; the turn's `text` is its label. */
export type AiTurnAction =
  | { id: "flashcards"; amount: AiNotebookAmount; sources: string[]; focus?: string; scope?: string }
  | { id: "questions"; sourceKey: string | null; sections: AiQuestionSection[]; typeIn?: boolean; style?: AiQuestionStyle }
  | {
      id: "fill_gaps";
      sourceKey: string | null;
      ideas: Array<{ term: string; page: number | null; conceptId?: string }>;
      pages: number[];
    }
  | { id: "more"; of: string }
  | { id: "passage"; sourceKey: string | null; page: number | null; text: string }
  | { id: "misses"; sourceKey: string | null; pages: number[]; terms: string[] }
  | { id: "overview" };

export type AiActionId = AiTurnAction["id"];

/** proposed → kept → saved, or discarded. `saved` is terminal. */
/** `superseded`: in a round a later refinement replaced. Not a decision, so it
 *  counts as neither staged nor discarded. */
export type AiStagedStatus = "proposed" | "kept" | "saved" | "discarded" | "superseded";

export type AiStagedCardType =
  | "basic"
  | "cloze"
  | "reversed"
  | "occlusion"
  | "mcq";

/** One generation session: a source, a selection, and everything that came out
 *  of it. Persisted so the pile survives closing the workspace. */
export interface AiSession {
  id: string;
  sourceKind: AiSourceKind;
  /** Vault path for a note or PDF; a short description for a selection. */
  sourceRef: string;
  /** The PDF hash already used for the OCR cache, when the source is a PDF. */
  sourceHash: string | null;
  /** Chapter ids, so Resume restores the tree as it was left. */
  selectedIds: string[];
  deckId: string | null;
  profileId: string | null;
  model: string | null;
  spendCents: number;
  /** Append-only prompt/answer log: refinement adds a turn, never rewrites one. */
  turns: AiSessionTurn[];
  /** A notebook's name and every source. Absent on sessions from before
   *  notebooks, which have only the source in the columns above. */
  notebook?: AiNotebook | null;
  archived: boolean;
  touchedAt: string;
  created: string;
  modified: string;
}

/** A card an answer cites, kept with the answer so the link outlives a change to the deck. */
export interface AiCitedCard {
  /** The number the answer's text names it by. */
  n: number;
  id: string;
  /** The source it was read from. */
  key: string;
  /** Its number in its own deck, when that differs. */
  at?: number;
}

export interface AiSessionTurn {
  role: "user" | "assistant";
  text: string;
  at: string;
  /** Set on action turns, so a later action can name the set it adds to. */
  id?: string;
  /** A Studio action; `text` then holds its label, which older builds show. */
  action?: AiTurnAction;
  /** Answers only: the pages cited, and what the answer said had no card. The
   *  turn log is a JSON blob, so these cost no migration. */
  pages?: number[];
  gaps?: Array<{ term: string; page: number | null }>;
  /** Answers over long sources: the pages and sections read in full. */
  read?: { pages: number[]; sections: string[]; cards?: Array<[number, number]> };
  /** Answers: the cards of ticked decks it cites. */
  cards?: AiCitedCard[];
  /** Answers: help the sources don't contain, and a tutor answer's question back. */
  beyond?: string;
  check?: string;
  /** The rounds that followed this turn, so a reopened thread keeps its shape. */
  rounds?: AiTurnRound[];
}

/** One round of cards: the rows it produced, and the round it replaced (by its
 *  position among the session's rounds). */
export interface AiTurnRound {
  rows: string[];
  replaces?: number;
}

/** A proposed card. Not a flashcard, which is why nothing here has a foreign
 *  key into `flashcards`. */
export interface AiStagedCard {
  id: string;
  sessionId: string;
  front: string;
  back: string;
  notes: string;
  cardType: AiStagedCardType;
  /** MCQ only: the option texts in file order. */
  options: string[] | null;
  /** MCQ only: indices of the correct options — several means multi-select. */
  correct: number[] | null;
  explanation: string | null;
  /** Cached local parse check; null when it has not been run. */
  valid: boolean | null;
  sourcePage: number | null;
  sectionIdx: number | null;
  conceptId: string | null;
  status: AiStagedStatus;
  /** null means unjudged — which is not the same as passing. */
  rubricVerdict: RubricVerdict | null;
  rubricCodes: RubricCode[];
  fixProposal: string | null;
  parentId: string | null;
  origin: CardOrigin;
  dedupHash: string | null;
  /** The notebook source the card came from; null on cards from before notebooks. */
  sourceKey?: string | null;
  created: string;
  modified: string;
}

/** One examinable concept from a source, cached by that source's hash. */
export interface AiSourceConcept {
  id: string;
  sourceHash: string;
  page: number;
  term: string;
  blurb: string;
  created: string;
  modified: string;
}
