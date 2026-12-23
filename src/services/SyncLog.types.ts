// Sync log op types (v=1). Each device's `.deckssynclog` file holds JSONL
// entries with the shape { hlc, s, v, o, p }; this module defines `o` and `p`.
//
// Schema-evolution rule: add new op types under v=1 freely (older clients
// skip unknown `o` values with a warning). Bump `v` only on structural
// changes that older clients cannot safely parse.
//
// Why short keys: typical record is ~150 bytes (vs ~250 for verbose JSON),
// which materially affects how fast iCloud uploads small log files.

import type { HLCValue } from "./HLC";
import type {
  AiSession,
  AiStagedCard,
  ExamAnswer,
  ExamSession,
  ExamSettings,
} from "../database/types";

export interface SyncLogEntryHeader {
  hlc: HLCValue;
  s: number;
  v: 1;
}

export type SyncOpV1 =
  | RateOp
  | RateUndoOp
  | DeckResetOp
  | SessionStartOp
  | SessionProgressOp
  | SessionEndOp
  | ProfileUpsertOp
  | ProfileDeleteOp
  | TagMappingUpsertOp
  | TagMappingDeleteOp
  | CustomDeckUpsertOp
  | CustomDeckDeleteOp
  | CustomDeckResetOp
  | CustomDeckCardAddOp
  | CustomDeckCardRemoveOp
  | CardSuspendOp
  | CardUnsuspendOp
  | CardBuryOp
  | CardUnburyOp
  | CardResetOp
  | HistoryRelinkOp
  | WeightSetUpsertOp
  | ExamSessionCompleteOp
  | AiSessionUpsertOp
  | AiStagedCardsUpsertOp
  | AiConceptsSaveOp
  | DirectoryDeckRemoveOp
  | DeckArchiveOp
  | StudyGoalOp
  | CardTagsOp
  | DirectoryProfileSettingsOp
  | ClientHelloOp;

export type SyncLogEntry = SyncLogEntryHeader & SyncOpV1;

// ---------- Reviews ---------------------------------------------------------

export interface RateOp {
  o: "rate";
  p: RateOpPayload;
}

/**
 * Reverts a previously-emitted `rate` op. The receiving device looks up the
 * referenced review_log row, copies oldState/oldDueAt/... back onto the
 * flashcard (only if the card's `modified` still matches the log's
 * `reviewedAt` — i.e., no newer change has touched the card in the meantime),
 * then deletes the log row.
 *
 * Emitted by Scheduler.undoLastReview when the original rate op has already
 * been flushed to disk. If the rate is still in the in-memory buffer, the
 * Scheduler drops it from the buffer instead — cleaner outcome since the op
 * never leaves the device.
 */
export interface RateUndoOp {
  o: "rate_undo";
  p: {
    // Points at the review_log row whose pre-state we'll roll the card
    // back to. The id is the same one the original `rate` op carried in
    // `p.log.id`, so receiving devices can correlate them.
    logId: string;
  };
}

/**
 * Bulk reset of a deck's progress: deletes all review_logs + review_sessions
 * for the deck and resets every card's FSRS state back to "new". The
 * resetAt timestamp serves as a wall-clock cutoff so a concurrent rate
 * from another device (newer than resetAt) survives the reset.
 *
 * One op covers a multi-row operation. The receiver re-evaluates which
 * cards belong to the deck locally — no need to enumerate ids in the
 * payload.
 */
/** A directory deck was removed on the origin device as of `at`. */
export interface DirectoryDeckRemoveOp {
  o: "directory_deck_remove";
  p: {
    deckId: string;
    at: string;
  };
}

/** A deck was archived, or unarchived when `archivedAt` is null, as of `at`. */
export interface DeckArchiveOp {
  o: "deck_archive";
  p: {
    deckId: string;
    archivedAt: string | null;
    at: string;
  };
}

/** A scope's study goal was set or changed, or removed when `targetDate` is null, as of `at`. */
export interface StudyGoalOp {
  o: "study_goal";
  p: {
    scope: string;
    targetDate: string | null;
    /** Weekday numbers from 0 for Sunday, as in "12345". */
    studyDays: string;
    minutes: number | null;
    cards: number | null;
    at: string;
    /** Missing from versions before levels, which only know goals by a date. */
    level?: string | null;
    /** How the days are filled; missing or null leaves what the receiver has. */
    fill?: string | null;
  };
}

/** Tags put on cards, or taken off them, as of `at`. */
export interface CardTagsOp {
  o: "card_tags";
  p: {
    cards: string[];
    add: string[];
    remove: string[];
    at: string;
  };
}

/** A learner's own settings on a package's profile, as of `modified`; settings is their JSON. */
export interface DirectoryProfileSettingsOp {
  o: "directory_profile_settings";
  p: {
    profileId: string;
    settings: string;
    modified: string;
  };
}

export interface DeckResetOp {
  o: "deck_reset";
  p: {
    deckId: string;
    // ISO timestamp of when the user triggered the reset. Cards modified
    // later than this are NOT touched by the receiver (cross-device
    // concurrent-rate protection). Logs/sessions whose timestamp is
    // later than this are also kept.
    resetAt: string;
  };
}

/**
 * Bulk reset of a custom deck's progress. Same semantics as `deck_reset`
 * but scoped to the cards reachable from `custom_deck_cards` (manual
 * type) or matching the deck's filter definition (filter type).
 */
export interface CustomDeckResetOp {
  o: "custom_deck_reset";
  p: {
    customDeckId: string;
    resetAt: string;
  };
}

export interface RateOpPayload {
  c: string; // card id
  st: number; // new stability
  d: number; // new difficulty
  due: string; // new due date (ISO)
  rep: number; // new repetitions
  lap: number; // new lapses
  state: "new" | "review";
  lastReviewed: string;
  interval: number;
  log: ReviewLogPayload;
}

export interface ReviewLogPayload {
  id: string;
  flashcardId: string;
  sessionId: string | null;
  lastReviewedAt: string;
  shownAt: string | null;
  reviewedAt: string;
  rating: number;
  ratingLabel: "again" | "hard" | "good" | "easy";
  timeElapsedMs: number | null;
  oldState: "new" | "review";
  oldRepetitions: number;
  oldLapses: number;
  oldStability: number;
  oldDifficulty: number;
  newState: "new" | "review";
  newRepetitions: number;
  newLapses: number;
  newStability: number;
  newDifficulty: number;
  oldIntervalMinutes: number;
  newIntervalMinutes: number;
  oldDueAt: string;
  newDueAt: string;
  elapsedDays: number;
  retrievability: number;
  requestRetention: number;
  profile: "STANDARD" | "TRAINED" | "INTENSIVE";
  maximumIntervalDays: number;
  minMinutes: number;
  fsrsWeightsVersion: string;
  schedulerVersion: string;
  noteModelId: string | null;
  cardTemplateId: string | null;
  contentHash: string | null;
  client: "web" | "desktop" | "mobile" | null;
  fsrsWeightSetId?: string | null;
}

// ---------- Sessions --------------------------------------------------------

export interface SessionStartOp {
  o: "session_start";
  p: {
    id: string;
    deckId: string;
    startedAt: string;
    goalTotal: number;
  };
}

export interface SessionProgressOp {
  o: "session_progress";
  p: {
    id: string;
    doneUnique: number;
  };
}

export interface SessionEndOp {
  o: "session_end";
  p: {
    id: string;
    endedAt: string;
  };
}

// ---------- Profiles --------------------------------------------------------

export interface ProfileUpsertOp {
  o: "profile_upsert";
  p: {
    id: string;
    name: string;
    hasNewCardsLimitEnabled: boolean;
    newCardsPerDay: number;
    hasReviewCardsLimitEnabled: boolean;
    reviewCardsPerDay: number;
    headerLevel: number;
    extraHeaderLevels?: number[];
    reviewOrder: "due-date" | "random";
    learningSteps: string;
    relearningSteps: string;
    fsrsRequestRetention: number;
    fsrsProfile: "STANDARD" | "TRAINED" | "INTENSIVE";
    clozeEnabled: boolean;
    clozeShowContext: "open" | "hidden";
    // Optional (added at v39): absent on ops from older clients — apply
    // falls back to the column defaults.
    examEnabled?: boolean;
    examSettings?: ExamSettings;
    // Optional (added at v40): read-aloud voice config. Absent on older ops —
    // apply falls back to NULL (OS default voice).
    ttsVoice?: string;
    ttsRate?: number;
    ttsLang?: string;
    // Optional (added with note positions): absent on older ops — apply keeps the stored value.
    newCardOrder?: "note" | "created" | "random";
    // Optional (added with cloze line groups): absent on older ops — apply keeps the stored value.
    clozeGroupByLine?: boolean;
    // Optional (added with inline cards): absent on older ops — apply keeps the stored value.
    inlineCardsEnabled?: boolean;
    // Optional (added with group daily limits): absent on older ops — apply keeps the stored value.
    groupDailyLimits?: boolean;
    // Optional (added with related-card burying): absent on older ops — apply keeps the stored value.
    buryRelatedCards?: boolean;
    isDefault: boolean;
    created: string;
    modified: string;
  };
}

// ---------- Exam attempts ---------------------------------------------------

// One completed exam attempt, carried as a single unit. Answers omit their
// derivable fields (id = `${session.id}:${ordinal}`, sessionId, created =
// session.created), which bounds the payload for large attempts. Apply is an
// idempotent union insert; in-progress attempts never emit anything.
export interface ExamSessionCompleteOp {
  o: "exam_session_complete";
  p: {
    session: ExamSession;
    answers: Array<Omit<ExamAnswer, "id" | "sessionId" | "created">>;
  };
}

export interface ProfileDeleteOp {
  o: "profile_delete";
  p: {
    id: string;
    deletedAt: string;
  };
}

// ---------- Trained FSRS weight sets ----------------------------------------

// Upsert (also covers soft-delete via deletedAt) of a trained weight set.
// Newer-wins by `modified`; rows are otherwise immutable history.
export interface WeightSetUpsertOp {
  o: "weight_set_upsert";
  p: {
    id: string;
    weights: string; // JSON array of 21 numbers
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
    deletedAt: string | null;
  };
}

// ---------- Tag mappings ----------------------------------------------------

export interface TagMappingUpsertOp {
  o: "tag_mapping_upsert";
  p: {
    id: string;
    profileId: string;
    tag: string;
    created: string;
  };
}

export interface TagMappingDeleteOp {
  o: "tag_mapping_delete";
  p: {
    id: string;
    deletedAt: string;
  };
}

// ---------- Custom decks ----------------------------------------------------

export interface CustomDeckUpsertOp {
  o: "custom_deck_upsert";
  p: {
    id: string;
    name: string;
    deckType: string;
    filterDefinition: string | null;
    lastReviewed: string | null;
    created: string;
    modified: string;
  };
}

export interface CustomDeckDeleteOp {
  o: "custom_deck_delete";
  p: {
    id: string;
    deletedAt: string;
  };
}

export interface CustomDeckCardAddOp {
  o: "custom_deck_card_add";
  p: {
    customDeckId: string;
    flashcardId: string;
    created: string;
  };
}

export interface CustomDeckCardRemoveOp {
  o: "custom_deck_card_remove";
  p: {
    customDeckId: string;
    flashcardId: string;
    removedAt: string;
  };
}

// ---------- Card state overlays (suspend / bury / reset) -------------------
//
// These ops are emitted by BaseDatabaseService.{suspend,unsuspend,bury,
// unbury,reset}Card and applied through SyncLog.handlers. Each carries a
// wall-clock `at` compared against the card's card_state_overlays row
// (only-if-newer upsert, then mirror onto the flashcards cache columns);
// for reset, `at` is additionally the review-log cutoff like `deck_reset`.
// The overlay table also merges last-writer-wins during bulk DB merges, so
// state survives even when the op log has been compacted.

export interface CardSuspendOp {
  o: "card_suspend";
  p: { c: string; at: string };
}

export interface CardUnsuspendOp {
  o: "card_unsuspend";
  p: { c: string; at: string };
}

export interface CardBuryOp {
  o: "card_bury";
  p: { c: string; until: string; at: string };
}

export interface CardUnburyOp {
  o: "card_unbury";
  p: { c: string; at: string };
}

export interface CardResetOp {
  o: "card_reset";
  p: { c: string; at: string };
}

/** Review history stranded under `from` belongs to card `c`; the receiver moves it unless `from` is live there. */
export interface HistoryRelinkOp {
  o: "history_relink";
  p: { links: Array<{ from: string; c: string }>; at: string };
}

// ---------- AI workbench ----------------------------------------------------

// Whole rows, sent only when they changed. Newer `modified` wins; a saved staged card stays saved.
export interface AiSessionUpsertOp {
  o: "ai_session_upsert";
  p: AiSession;
}

export interface AiStagedCardsUpsertOp {
  o: "ai_staged_cards_upsert";
  p: { rows: AiStagedCard[] };
}

// One extraction pass over some pages of a source; per page, the later pass wins.
export interface AiConceptsSaveOp {
  o: "ai_concepts_save";
  p: {
    sourceHash: string;
    pages: number[];
    concepts: Array<{ page: number; term: string; blurb: string }>;
    at: string;
  };
}

// ---------- Devices ---------------------------------------------------------

// Written at start and daily, so other devices can tell what this one reads
// (`identity` 2: id-carrying anchor tokens). Changes nothing when applied.
export interface ClientHelloOp {
  o: "client_hello";
  /** `memory` 7: schedules with FSRS-7 sets. Absent on builds before it. */
  p: { identity?: number; memory?: number };
}

// ---------- Type-guard for parsed-but-unvalidated entries -------------------

// All op type names recognized at v=1. Used by the parser to skip unknown
// op types from newer plugin versions with a warning.
export const KNOWN_OP_TYPES_V1: ReadonlySet<SyncOpV1["o"]> = new Set([
  "rate",
  "rate_undo",
  "deck_reset",
  "session_start",
  "session_progress",
  "session_end",
  "profile_upsert",
  "profile_delete",
  "tag_mapping_upsert",
  "tag_mapping_delete",
  "custom_deck_upsert",
  "custom_deck_delete",
  "custom_deck_reset",
  "custom_deck_card_add",
  "custom_deck_card_remove",
  "card_suspend",
  "card_unsuspend",
  "card_bury",
  "card_unbury",
  "card_reset",
  "history_relink",
  "weight_set_upsert",
  "exam_session_complete",
  "ai_session_upsert",
  "ai_staged_cards_upsert",
  "ai_concepts_save",
  "directory_deck_remove",
  "deck_archive",
  "study_goal",
  "card_tags",
  "directory_profile_settings",
  "client_hello",
]);
