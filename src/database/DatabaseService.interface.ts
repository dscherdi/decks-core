import type { TagScopeOptions } from "../utils/deck-tags";
import type { HistoryRecoveryResult } from "../services/ReviewHistoryRecovery";
import type {
  Deck,
  DeckProfile,
  DeckWithProfile,
  ProfileTagMapping,
  Flashcard,
  ReviewLog,
  ReviewSession,
  CramSession,
  CramCard,
  ExamSession,
  ExamAnswer,
  TypedGradingMode,
  CustomDeck,
  CustomDeckType,
  FsrsWeightSet,
  DeckTemplate,
  AiSession,
  AiSessionTurn,
  AiSourceConcept,
  AiStagedCard,
} from "./types";
import type { SqlJsValue, SqlRecord, SqlRow } from "./sql-types";
import type { ConceptCard } from "../services/ai/concepts";
import type { SessionCounts } from "../services/ai/hub";
import type { SyncData, SyncResult } from "../services/FlashcardSynchronizer";
import type { CardTagChange } from "../services/card-tags";
import type { GoalTerms } from "../services/study-goal";
import type { FilterCompileOptions } from "../services/FilterEngine";
import type { SyncOpV1 } from "../services/SyncLog.types";
import type { DirectoryDeckRecord, MaterialiseAllResult } from "../services/directory/DirectoryStore";
import type { DpkgImportResult } from "../services/directory/import";
import type { OwnPackageInput } from "../services/directory/own-package";
import type { HistoryLink } from "../services/ReviewHistoryRecovery";

export interface QueryConfig {
  asObject?: boolean;
}

/** Minimal sync log interface — satisfied by the full SyncLog class. */
export interface ISyncLog {
  append<T extends SyncOpV1>(op: T): number;
  cancelBufferedRate?: (logId: string) => boolean;
}

/** Minimal logger interface — satisfied by the plugin's Logger class and console. */
export interface ILogger {
  debug(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  performance?(label: string, ...args: unknown[]): void;
}

/** Minimal backup service interface — satisfied by the plugin's BackupService class. */
export interface IBackupService {
  // Return value is ignored by the scheduler; widened so concrete services
  // that return a backup path (Promise<string>) satisfy the interface.
  createBackup(db: IDatabaseService): Promise<unknown>;
}

export interface IDatabaseService {
  migrationNotice: string | null;

  initialize(): Promise<void>;
  // Resolves when the DB is ready for operations (worker/SQL.js up). Ops queue
  // behind it, so callers only need this to sequence post-init work in onload.
  whenReady(): Promise<void>;
  close(): Promise<void>;
  save(): Promise<void>;

  setFilterCompileOptions(options: FilterCompileOptions): void;
  setSyncLog(syncLog: ISyncLog): void;
  isDirty(): boolean;

  getDeckLastSyncedMtime(deckId: string): Promise<number>;
  setDeckLastSyncedMtime(deckId: string, mtime: number): Promise<void>;
  clearLastSyncedMtimeForProfile(profileId: string): Promise<void>;
  getAllDeckSyncMeta(): Promise<
    { id: string; filepath: string; lastSyncedMtime: number }[]
  >;

  // Anchor bindings (durable anchor-key -> card-id records, append-only)
  getAnchorBinding(anchor: string): Promise<string | null>;
  insertAnchorBindings(
    rows: { anchor: string; flashcardId: string }[]
  ): Promise<void>;
  setFlashcardAnchor(flashcardId: string, anchor: string): Promise<void>;
  countNodeCards(deckId: string, sourceNodeId: string): Promise<number>;
  getReviewedUnanchoredCards(): Promise<Flashcard[]>;

  createDeck(
    deck: Omit<Deck, "created" | "modified" | "profileId"> & { id?: string; profileId?: string }
  ): Promise<string>;
  getDeckById(id: string): Promise<Deck | null>;
  getDeckByFilepath(filepath: string): Promise<Deck | null>;
  getDeckByTag(tag: string): Promise<Deck | null>;
  getAllDecks(): Promise<Deck[]>;
  updateDeck(id: string, updates: Partial<Deck>): Promise<void>;
  updateDeckTimestamp(deckId: string): Promise<void>;
  updateDeckLastReviewed(deckId: string, timestamp: string): Promise<void>;
  setDeckFileTags(deckId: string, fileTags: string[]): Promise<void>;
  // Deck template cache (synced from the template folder).
  getAllDeckTemplates(): Promise<DeckTemplate[]>;
  upsertDeckTemplate(
    template: Omit<DeckTemplate, "created" | "modified">
  ): Promise<void>;
  deleteDeckTemplateByFile(sourceFile: string): Promise<void>;

  // Deck directory: decks installed from .dpkg packages
  /** Store a package's deck and build its rows; saves straight away. */
  importDirectoryPackage(bytes: Uint8Array): Promise<DpkgImportResult>;
  materialiseDirectoryDecks(): Promise<MaterialiseAllResult>;
  /** Installed packages; with `includeRemoved`, the removed ones too, as their removal leaves them. */
  listDirectoryDecks(includeRemoved?: boolean): Promise<DirectoryDeckRecord[]>;
  /** Templates that bind only within this directory deck. */
  getDirectoryTemplates(deckId: string): Promise<DeckTemplate[]>;
  /** Tombstone the deck, drop its rows and tell other devices; saves straight away. */
  removeDirectoryDeck(deckId: string): Promise<void>;
  /** Store a package the user's own import built, replacing an earlier one of the same name; saves straight away. */
  storeOwnPackage(input: OwnPackageInput): Promise<DpkgImportResult>;
  /**
   * After its notes synced: move a library package's history onto the note cards, remove the
   * package and tell other devices; saves straight away. Returns the reviews moved.
   */
  finishLibraryCopy(packageId: string, links: HistoryLink[]): Promise<number>;
  /** Set the learner's own study settings on a package's profile; null goes back to the package's. */
  setDirectoryProfileSettings(
    profileId: string,
    updates: Partial<Omit<DeckProfile, "id" | "created" | "modified" | "isDefault">> | null
  ): Promise<void>;
  renameDeckTemplate(
    oldSourceFile: string,
    newSourceFile: string,
    newId: string
  ): Promise<void>;
  renameDeck(
    oldDeckId: string,
    newDeckId: string,
    newName: string,
    newFilepath: string
  ): Promise<void>;
  deleteDeck(id: string): Promise<void>;
  deleteDeckByFilepath(filepath: string): Promise<void>;
  getDecksByTag(tag: string): Promise<Deck[]>;

  createProfile(profile: Omit<DeckProfile, "created" | "modified">): Promise<string>;
  getProfileById(id: string): Promise<DeckProfile | null>;
  getProfileByName(name: string): Promise<DeckProfile | null>;
  getAllProfiles(): Promise<DeckProfile[]>;
  getDefaultProfile(): Promise<DeckProfile>;
  updateProfile(
    id: string,
    updates: Partial<Omit<DeckProfile, "id" | "created" | "modified" | "isDefault">>
  ): Promise<void>;
  deleteProfile(id: string): Promise<void>;
  getDeckCountForProfile(profileId: string): Promise<number>;
  getDecksByProfile(profileId: string): Promise<Deck[]>;

  createTagMapping(profileId: string, tag: string): Promise<string>;
  getTagMappingsForProfile(profileId: string): Promise<ProfileTagMapping[]>;
  getAllTagMappings(): Promise<ProfileTagMapping[]>;
  getProfileIdForTag(tag: string): Promise<string | null>;
  /**
   * Resolve a profile from an ordered list of a deck's tags. Earlier tags win
   * outright, so a deck tag's mapping is never overridden by one its note picked
   * up from a flat tag; within one tag the most specific mapping wins.
   */
  getProfileIdForTags(tags: readonly string[]): Promise<string | null>;
  deleteTagMapping(id: string): Promise<void>;
  applyProfileToTag(profileId: string, tag: string, scope?: TagScopeOptions): Promise<number>;

  getDeckWithProfile(deckId: string): Promise<DeckWithProfile | null>;
  getAllDecksWithProfiles(): Promise<DeckWithProfile[]>;

  /**
   * `id` is optional: omitted, it is derived from the front text. Callers that
   * mint their own — cloze, reverse, occlusion and spatial cards all use a
   * different scheme from a plain front hash — pass it explicitly.
   */
  createFlashcard(
    flashcard: Omit<Flashcard, "id" | "created" | "modified"> & { id?: string }
  ): Promise<void>;
  getFlashcardById(flashcardId: string): Promise<Flashcard | null>;
  getFlashcardsByDeck(deckId: string): Promise<Flashcard[]>;
  getAllFlashcards(): Promise<Flashcard[]>;
  getAllFlashcardTags(): Promise<string[]>;
  getDueFlashcards(deckId: string): Promise<Flashcard[]>;
  getReviewableFlashcards(deckId: string): Promise<Flashcard[]>;
  getNewCardsForReview(deckId: string): Promise<Flashcard[]>;
  getReviewCardsForReview(deckId: string): Promise<Flashcard[]>;
  updateFlashcard(flashcardId: string, updates: Partial<Flashcard>): Promise<void>;
  updateFlashcardDeckIds(oldDeckId: string, newDeckId: string): Promise<void>;
  migrateFlashcardIdentity(
    oldId: string,
    newCard: Omit<Flashcard, "created" | "modified">
  ): Promise<void>;
  deleteFlashcard(id: string): Promise<void>;
  deleteFlashcardsByFile(sourceFile: string): Promise<void>;

  syncFlashcardsForDeck(
    data: SyncData,
    progressCallback?: (progress: number, message?: string) => void
  ): Promise<SyncResult>;
  syncFlashcardsForDeckWorker?(
    data: SyncData,
    progressTracker?: unknown
  ): Promise<SyncResult>;

  batchCreateFlashcards(
    flashcards: Array<Omit<Flashcard, "created" | "modified">>
  ): Promise<void>;
  batchUpdateFlashcards(
    updates: Array<{ id: string; updates: Partial<Flashcard> }>
  ): Promise<void>;
  batchDeleteFlashcards(flashcardIds: string[]): Promise<void>;
  // Delete cards whose deck_id has no matching deck row (dangling orphans). Run on
  // a full sync after adoption; returns the number removed.
  pruneOrphanedFlashcards(): Promise<number>;

  createReviewLog(log: Omit<ReviewLog, "id">): Promise<void>;
  insertReviewLog(reviewLog: ReviewLog): Promise<void>;
  getLatestReviewLogForFlashcard(flashcardId: string): Promise<ReviewLog | null>;
  getReviewLogById(reviewLogId: string): Promise<ReviewLog | null>;
  getLatestReviewLogForSession(sessionId: string): Promise<ReviewLog | null>;
  deleteReviewLogById(reviewLogId: string): Promise<void>;
  getAllReviewLogs(): Promise<ReviewLog[]>;
  reviewLogExists(reviewLogId: string): Promise<boolean>;
  getReviewLogsByDeck(deckId: string): Promise<ReviewLog[]>;
  getReviewLogsByDecks(deckIds: string[]): Promise<ReviewLog[]>;
  getReviewLogsForTraining(): Promise<ReviewLog[]>;

  saveTrainedWeightSet(
    input: Omit<FsrsWeightSet, "id" | "created" | "modified" | "deletedAt">
  ): Promise<string>;
  /** The newest live FSRS-6 set, or with a version older builds can't read (e.g. "fsrs-7"), that model's. */
  getActiveTrainedWeightSet(weightsVersion?: string): Promise<FsrsWeightSet | null>;
  getAllTrainedWeightSets(): Promise<FsrsWeightSet[]>;
  /** Soft-deletes the live FSRS-6 sets, or with a version, that model's. */
  clearTrainedWeights(weightsVersion?: string): Promise<void>;

  createReviewSession(session: Omit<ReviewSession, "id">): Promise<string>;
  getReviewSessionById(sessionId: string): Promise<ReviewSession | null>;
  getActiveReviewSession(deckId: string): Promise<ReviewSession | null>;
  getAllReviewSessions(): Promise<ReviewSession[]>;
  updateReviewSessionDoneUnique(sessionId: string, doneUnique: number): Promise<void>;
  endReviewSession(sessionId: string): Promise<void>;
  insertReviewSession(session: ReviewSession): Promise<void>;
  reviewSessionExists(sessionId: string): Promise<boolean>;
  isCardReviewedInSession(sessionId: string, flashcardId: string): Promise<boolean>;
  countCardReviewsInSession(sessionId: string, flashcardId: string): Promise<number>;

  // Cram (drill) — isolated from real scheduling and review history.
  createCramSession(
    session: Omit<CramSession, "id" | "created" | "modified">
  ): Promise<string>;
  getCramSessionById(id: string): Promise<CramSession | null>;
  getActiveCramSessionForDeck(deckKey: string): Promise<CramSession | null>;
  updateCramSessionProgress(id: string, graduatedCount: number): Promise<void>;
  endCramSession(id: string): Promise<void>;
  batchCreateCramCards(
    cards: Array<Omit<CramCard, "created" | "modified">>
  ): Promise<void>;
  getCramCardById(id: string): Promise<CramCard | null>;
  getNextDueCramCard(sessionId: string): Promise<CramCard | null>;
  countRemainingCramCards(sessionId: string): Promise<number>;
  updateCramCard(
    id: string,
    updates: {
      tempState: CramCard["tempState"];
      tempStability: number;
      tempDifficulty: number;
      tempInterval: number;
      tempDueAt: string;
      reps: number;
    }
  ): Promise<void>;
  graduateCramCard(id: string, graduatedAt: string, reps: number): Promise<void>;
  /** Writes back a snapshot taken before a cram rating, graduation included. */
  restoreCramCard(card: CramCard): Promise<void>;

  // Exam attempts — append-only results store, isolated from review history.
  // completeExamSession writes answers first and the session row last: the
  // session row is the commit marker, so partial writes stay invisible and
  // re-runs are idempotent (INSERT OR IGNORE + deterministic answer ids).
  getExamEnabledDeckIds(): Promise<string[]>;
  getDeckExamContexts(): Promise<
    Array<{ deckId: string; examEnabled: boolean; typedGrading: TypedGradingMode }>
  >;
  countReviewedCardsBecomingQuestions(profileId: string): Promise<number>;
  completeExamSession(
    session: Omit<ExamSession, "created">,
    answers: Array<Omit<ExamAnswer, "id" | "sessionId" | "created">>
  ): Promise<void>;
  getExamSessionsForDeckKey(deckKey: string, limit?: number): Promise<ExamSession[]>;
  getExamAnswersForSession(sessionId: string): Promise<ExamAnswer[]>;

  // AI workbench
  createAiSession(
    session: Omit<AiSession, "id" | "created" | "modified" | "touchedAt">
  ): Promise<string>;
  getAiSession(id: string): Promise<AiSession | null>;
  getAiSessions(includeArchived?: boolean): Promise<AiSession[]>;
  updateAiSession(
    id: string,
    patch: Partial<
      Pick<
        AiSession,
        | "sourceKind"
        | "sourceRef"
        | "sourceHash"
        | "selectedIds"
        | "deckId"
        | "profileId"
        | "model"
        | "spendCents"
        | "turns"
        | "archived"
        | "notebook"
      >
    >,
    options?: { touch?: boolean }
  ): Promise<void>;
  appendAiSessionTurn(id: string, turn: AiSessionTurn): Promise<void>;
  deleteAiSession(id: string): Promise<void>;
  createAiStagedCards(
    cards: Array<Omit<AiStagedCard, "created" | "modified">>
  ): Promise<void>;
  getAiStagedCards(sessionId: string): Promise<AiStagedCard[]>;
  getFlaggedAiStagedCards(): Promise<AiStagedCard[]>;
  updateAiStagedCard(
    id: string,
    patch: Partial<
      Pick<
        AiStagedCard,
        | "front"
        | "back"
        | "notes"
        | "status"
        | "valid"
        | "rubricVerdict"
        | "rubricCodes"
        | "fixProposal"
        | "conceptId"
      >
    >
  ): Promise<void>;
  getAiSessionCounts(): Promise<Record<string, SessionCounts>>;
  getAiOutcome(sinceIso: string): Promise<{ saved: number; discarded: number }>;
  saveAiConcepts(
    sourceHash: string,
    pages: number[],
    concepts: Array<{ page: number; term: string; blurb: string }>
  ): Promise<void>;
  getAiConcepts(sourceHash: string): Promise<AiSourceConcept[]>;
  getAiExtractedPages(sourceHash: string): Promise<number[]>;
  clearAiConcepts(sourceHash: string): Promise<void>;
  getAiCardOrigins(
    cardIds: readonly string[],
  ): Promise<
    Map<string, { page: number | null; sourceHash: string | null; sourceRef: string }>
  >;
  /** `studyOnly` leaves out questions, which are exam material rather than cards. */
  getAiCardsForSource(
    sourceHash: string,
    excludeSessionId?: string,
    studyOnly?: boolean,
  ): Promise<ConceptCard[]>;

  createCustomDeck(
    name: string,
    deckType?: CustomDeckType,
    filterDefinition?: string | null,
    id?: string
  ): Promise<string>;
  getCustomDeckById(id: string): Promise<CustomDeck | null>;
  getCustomDeckByName(name: string): Promise<CustomDeck | null>;
  getAllCustomDecks(): Promise<CustomDeck[]>;
  updateCustomDeck(
    id: string,
    updates: { name?: string; filterDefinition?: string | null }
  ): Promise<void>;
  updateCustomDeckLastReviewed(id: string, timestamp: string): Promise<void>;
  deleteCustomDeck(id: string): Promise<void>;

  addCardsToCustomDeck(customDeckId: string, flashcardIds: string[]): Promise<void>;
  removeCardsFromCustomDeck(customDeckId: string, flashcardIds: string[]): Promise<void>;
  removeAllCardsFromCustomDeck(customDeckId: string): Promise<void>;
  getFlashcardsForCustomDeck(customDeckId: string): Promise<Flashcard[]>;
  getCustomDecksForFlashcard(flashcardId: string): Promise<CustomDeck[]>;
  getFlashcardIdsForCustomDeck(customDeckId: string): Promise<string[]>;

  countNewCardsCustomDeck(customDeckId: string): Promise<number>;
  countDueCardsCustomDeck(customDeckId: string): Promise<number>;
  countTotalCardsCustomDeck(customDeckId: string): Promise<number>;

  getDueCardsForCustomDeck(customDeckId: string): Promise<Flashcard[]>;
  getNewCardsForCustomDeck(customDeckId: string): Promise<Flashcard[]>;

  getDailyReviewCounts(
    deckId: string,
    nextDayStartsAt?: number
  ): Promise<{ newCount: number; reviewCount: number }>;

  countNewCards(deckId: string): Promise<number>;
  countDueCards(deckId: string): Promise<number>;
  countTotalCards(deckId: string): Promise<number>;
  countAllCards(): Promise<number>;
  countMatureCards(deckId: string): Promise<number>;
  // Batched per-deck stats for ALL decks in one grouped query each (fast deck-list refresh).
  getDeckCardStatsBatch(): Promise<
    { deckId: string; total: number; newCount: number; dueCount: number; matureCount: number }[]
  >;
  getDailyReviewCountsBatch(
    nextDayStartsAt?: number
  ): Promise<{ deckId: string; newCount: number; reviewCount: number }[]>;

  countNewCardsToday(deckId: string, nextDayStartsAt?: number): Promise<number>;
  countReviewCardsToday(deckId: string, nextDayStartsAt?: number): Promise<number>;
  // Distinct cards (new + review) studied today across ALL decks (global daily cap).
  countCardsStudiedTodayAllDecks(nextDayStartsAt?: number): Promise<number>;

  purgeDatabase(): Promise<void>;
  resetDeckProgress(deckId: string): Promise<void>;
  resetCustomDeckProgress(customDeckId: string): Promise<void>;
  /** Old id formulas only, with no sync op: the path for restoring pre-v36 backups. */
  rebuildCardStateFromReviewLogs(): Promise<number>;
  /** Re-attaches stranded history by old id and by content, and tells other devices. */
  recoverReviewHistory(): Promise<HistoryRecoveryResult>;

  /** Takes a deck out of studying, or back into it with its schedule as it was. */
  setDeckArchived(deckId: string, archived: boolean): Promise<void>;
  /** Sets the goal of a statistics scope, or removes it with null; returns when, as the goal's `modified`. */
  setStudyGoal(scope: string, terms: GoalTerms | null): Promise<string>;
  /** Carries a goal along when its scope takes a new id, folders with the folders inside them. */
  moveStudyGoal(from: string, to: string): Promise<void>;
  /** Puts tags on cards or takes them off, without touching their notes. */
  changeCardTags(cardIds: string[], change: CardTagChange): Promise<void>;
  suspendCard(cardId: string): Promise<void>;
  unsuspendCard(cardId: string): Promise<void>;
  batchSuspendCards(cardIds: string[]): Promise<void>;
  batchUnsuspendCards(cardIds: string[]): Promise<void>;
  buryCard(cardId: string, untilIso: string): Promise<void>;
  unburyCard(cardId: string): Promise<void>;
  batchBuryCards(cardIds: string[], untilIso: string): Promise<void>;
  batchUnburyCards(cardIds: string[]): Promise<void>;
  resetCard(cardId: string): Promise<void>;
  batchResetCards(cardIds: string[]): Promise<void>;

  querySql<T>(sql: string, params: SqlJsValue[], config: { asObject: true }): Promise<T[]>;
  querySql(sql: string, params?: SqlJsValue[], config?: { asObject?: false }): Promise<SqlRow[]>;
  querySql<T = SqlRecord>(
    sql: string,
    params?: SqlJsValue[],
    config?: QueryConfig
  ): Promise<T[] | SqlJsValue[][]>;

  executeSql(sql: string, params?: SqlJsValue[]): Promise<void>;

  createBackupDatabase(backupPath: string): Promise<void>;
  restoreFromBackupDatabase(backupPath: string): Promise<void>;
  /** Restore directly from raw SQLite bytes (e.g. a user-supplied backup file). */
  restoreFromBackupData(backupData: Uint8Array): Promise<void>;
  exportDatabaseToBuffer(): Promise<Uint8Array>;
  createBackupDatabaseInstance(backupData: Uint8Array): Promise<string | object>;
  queryBackupDatabase(backupDb: string | object, sql: string): Promise<SqlJsValue[][]>;
  closeBackupDatabaseInstance(backupDb: string | object): Promise<void>;

  syncWithDisk(): Promise<void>;

  getJournalState(): Promise<JournalStateRow[]>;
  upsertJournalState(row: JournalStateRow): Promise<void>;
}

export interface JournalStateRow {
  sourceDeviceId: string;
  lastAppliedSeq: number;
  lastAppliedHlc: string;
  lastAppliedAt: string;
}
