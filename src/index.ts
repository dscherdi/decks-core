// Algorithm — single source of truth (the plugin re-exports these).
export * from "./algorithm/fsrs";
export * from "./algorithm/fsrs-weights";
export * from "./algorithm/fsrs7";
export * from "./algorithm/fsrs7-memory";
export * from "./algorithm/model-comparison";
export * from "./algorithm/deck-model";
export * from "./algorithm/fsrs-training-data";
export * from "./algorithm/fsrs-bounds";
export * from "./algorithm/fsrs-optimizer";

// Database types & SQL — single source of truth (the plugin re-exports these).
export * from "./database/types";
export {
  SQL_QUERIES,
  CUSTOM_DECK_SERVES,
  ARCHIVED_DECK_IDS,
  NOT_ARCHIVED,
  DECK_ARCHIVES_SQL,
  STUDY_GOALS_SQL,
  CARD_TAGS_SQL,
  CREATE_TABLES_SQL,
  DIRECTORY_TABLES_SQL,
  CURRENT_SCHEMA_VERSION,
  BACKUP_TABLES_SQL,
  buildMigrationSQL,
} from "./database/schemas";
export { remapCardIdsToDeckIndependent } from "./database/remapCardIds";
export * from "./database/note-order";
export * from "./database/added-columns";
export * from "./services/deck-archive";
export * from "./services/study-goal";
export * from "./services/goal-days";
export * from "./services/goal-planner";
export * from "./services/goal-changes";
export * from "./services/goal-progress";
export * from "./services/goal-cover";
export * from "./services/goal-plans";
export * from "./services/goal-search";
export * from "./utils/goal-form";
export * from "./utils/goal-road";
export * from "./utils/goal-view";
export * from "./services/deck-reminders";
export * from "./services/untagged-decks";
export * from "./services/card-tags";
export * from "./services/profile-merge";
export * from "./utils/block-insertion";
export * from "./services/card-edit";
export * from "./services/quick-filters";
export * from "./database/review-totals";
export * from "./database/review-quarter-hours";
export * from "./database/kept-review-sums";
export type { KeptSumsBuild, KeptSumsState } from "./database/kept-sums";
export * from "./database/profile-parsing";
export * from "./database/sql-types";
export {
  aiConceptId,
  aiSessionValues,
  aiStagedCardValues,
  parseNotebook,
  applyRowPatch,
} from "./database/ai-rows";
export type {
  IDatabaseService,
  ISyncLog,
  ILogger,
  IBackupService,
  QueryConfig,
  JournalStateRow,
} from "./database/DatabaseService.interface";

// Deck directory: .dpkg packages and the decks installed from them.
export * from "./services/directory";
export { sha256Hex } from "./utils/sha256";
export { DEFAULT_AI_SOURCES_FOLDER, DEFAULT_DIRECTORY_MEDIA_FOLDER, DEFAULT_PDF_OCR_FOLDER } from "./utils/vault-folders";
export type { JsonValue, JsonObject } from "./utils/json";

// Services
export { FlashcardParser } from "./services/FlashcardParser";
export type { ParsedFlashcard, ParseOptions, InlineSectionStat } from "./services/FlashcardParser";
export * from "./utils/inline-cards";
export * from "./utils/section-decks";
export * from "./services/InlineCards";
export {
  isOcclusionV2,
  serializeOcclusionBack,
  parseOcclusionBack,
  occlusionV2HashInput,
  activeMaskIdForCard,
  occlusionImageLinkpath,
} from "./services/occlusion/OcclusionV2";
export { OcclusionV2Parser } from "./services/occlusion/OcclusionV2Parser";
export {
  occlusionFromEmbed,
  type OcclusionFromEmbed,
  type OcclusionFromEmbedOptions,
} from "./services/occlusion/OcclusionFromEmbed";
export {
  OCCLUSION_V2_VERSION,
  type OcclusionMask,
  type OcclusionDoc,
  type OcclusionParseResult,
} from "./services/occlusion/OcclusionV2.types";
export { CanvasParser } from "./services/CanvasParser";
export type { CanvasContent, CanvasTextNode } from "./services/CanvasParser";
export { CanvasFlashcardExtractor } from "./services/CanvasFlashcardExtractor";
export { compileFilter } from "./services/FilterEngine";
export type { FilterCompileOptions, CompiledFilter } from "./services/FilterEngine";
export { evaluateFilter } from "./services/FilterEvaluator";
export {
  formatBadgeParts,
  formatBadgeLabel,
  isPositiveFlag,
} from "./services/FilterBadgeFormatter";
export type { BadgeParts, DeckLookup } from "./services/FilterBadgeFormatter";
export { Scheduler } from "./services/Scheduler";
export type {
  SchedulerOptions,
  SchedulingPreview,
  SessionProgress,
  NewSession,
  ClozeStep,
  SessionOptions,
  CramBreakdown,
} from "./services/Scheduler";
export {
  StatisticsService,
  knowledgePoints,
  predictionFallsShort,
  predictionModelOf,
  PREDICTION_BANDS,
  PREDICTION_CHECK_MIN_REVIEWS,
  PREDICTION_SHORT_POINTS,
  RECALL_BANDS,
} from "./services/StatisticsService";
export type {
  PredictionBand,
  PredictionCheck,
  PredictionModel,
  RecallToday,
  StatisticsRange,
  StatisticsTimeframe,
  KnowledgePoint,
  PeriodSummary,
  DueForecast,
  TroubleCard,
  TroubleCards,
  TrueRetentionStats,
  StudySimulation,
  StudySimulationDay,
  StatisticsScope,
} from "./services/StatisticsService";
export { simulateStudy, blendGradeSplit, DEFAULT_GRADE_SPLIT } from "./services/study-simulation";
export type {
  SimulationCard,
  GradeSplit,
  SimulationDeck,
  SimulatedDay,
  SimulationOptions,
} from "./services/study-simulation";
export { CustomDeckService } from "./services/CustomDeckService";
export { TagGroupService } from "./services/TagGroupService";
export { computeCardHealth, isCardLeech, isCardDense } from "./services/CardHealth";
export type {
  CardHealthThresholds,
  CardHealth,
  ExamHealthContext,
  ExamHealthIssue,
} from "./services/CardHealth";
export { SessionLog, buildSessionReport, latestAgainIds, loadSessionReport } from "./services/SessionReport";
export type { SessionAnswer, SessionReport, SessionReportKind, MissedCard } from "./services/SessionReport";
export { classifyExamBody, examQuestionCount, exerciseItemQuestionCount } from "./services/ExamClassifier";
export type {
  ExamOption,
  ExamInvalidReason,
  ExamBodyClassification,
  ExamExerciseItem,
} from "./services/ExamClassifier";
export {
  stripInlineMarkdown,
  normalizeExamAnswer,
  isTypedAnswerCorrect,
  indexSetsEqual,
  getTypeInAnswerLine,
  checkTypeInGradability,
  extractAnswerNumbers,
  numericAnswerVerdict,
  localMeaningVerdict,
  looksLikeCodeAnswer,
} from "./services/ExamGrading";
export type { TypeInGradability } from "./services/ExamGrading";
export { shuffleInPlace, sampleWithoutReplacement } from "./utils/sampling";
export {
  applyDeckDailyLimits,
  buildLimitPools,
  groupDayCounts,
  limitDeckStatRows,
  limitGroupCounts,
  newCardLimit,
  planNewCards,
} from "./utils/daily-limits";
export type {
  DailyLimitProfile,
  DayCounts,
  StudiedToday,
  NewCardPlan,
  LimitPool,
  LimitPools,
  LimitedGroup,
  PooledLimitProfile,
} from "./utils/daily-limits";
export {
  ExamAttempt,
  buildExamPool,
  buildExamSetupPool,
  drawExamQuestions,
  examQuestionText,
  examAnswerMarkdown,
  examUnits,
  sampleExamUnits,
  groupExamExercises,
  EXAM_TARGET_BLANK,
  EXAM_INERT_BLANK,
  MAX_EXAM_ANSWER_LENGTH,
} from "./services/ExamAttempt";
export {
  answerFromDraft,
  answerImageUrl,
  emptyAnswerDraft,
  isDrawnAnswer,
} from "./services/exam-answer-draft";
export type { ExamAnswerDraft, ExamAnswerWay } from "./services/exam-answer-draft";
export { drawInkStroke, hasInk, inkFrame, paintInk } from "./utils/ink";
export type { InkPoint, InkStroke, InkTool } from "./utils/ink";
export type {
  ExamExercise,
  ExamMaterial,
  ExamQuestion,
  ExamAnswerImage,
  ExamGivenAnswer,
  ExamQuestionOutcome,
  ExamSkipReason,
  ExamPool,
  ExamSetupPool,
  ExamJudgeItem,
} from "./services/ExamAttempt";
export {
  EXAM_ATTEMPTS_SHOWN,
  EXAM_QUESTION_CARD_TYPES,
  NO_EXAM_DATA,
  addReadiness,
  emptyReadiness,
  examKeyOf,
  examNumbersFor,
  examTargets,
  loadExamAttempts,
  loadExamData,
  loadExamReadiness,
  nodeOpensExam,
  readinessLevel,
  readinessPercent,
  readinessTotal,
  studyDeckIds,
} from "./services/ExamProgress";
export type {
  ExamAttemptSummary,
  ExamData,
  ExamNumbers,
  ExamReadiness,
  ExamReadinessLevel,
} from "./services/ExamProgress";
export {
  addForecast,
  addLevels,
  emptyLevels,
  FORECAST_DAYS,
  forecastBounds,
  levelTotal,
  loadDeckForecasts,
  loadDeckLateCounts,
  loadDeckLevels,
  loadDeckOpenCountsAt,
  loadNodeLevels,
  sumNodeLevels,
  loadNodeNumbers,
  loadRecentDecks,
  masteryPercent,
  masteryShare,
  matureOrBetter,
  summarizeCards,
} from "./services/DeckNumbers";
export type { DeckLevels, LevelCounts, OpenCountsAt, RecentDeck } from "./services/DeckNumbers";
export { studyStreak, type StudyStreak } from "./utils/streak";
export { judgePending, judgeTimeoutMs } from "./services/ExamJudging";
export type { ExamJudge, ExamJudgement, ExamJudgeVerdict, JudgeOutcome } from "./services/ExamJudging";
export { FsrsOptimizationService, type TrainedWeights, type WeightModel, type WeightTrainer } from "./services/FsrsOptimizationService";
export { createWasmTrainer, FsrsTrainerError } from "./services/fsrs-wasm-trainer";
export { allMemoryReviews, cardMemoryReviews, memoryReviewOf, type MemoryReviewRow } from "./services/memory-history";
export {
  applyModelChoice,
  currentModel,
  MIN_MODEL_GAIN,
  trainModels,
  type ModelChoice,
  type ModelScorer,
  type ModelTrainingOptions,
  type TrainedModel,
} from "./services/model-training";
export { FlashcardSynchronizer, contentCardId } from "./services/FlashcardSynchronizer";
export type {
  SyncData,
  SyncResult,
  RawDatabase,
  RawStatement,
} from "./services/FlashcardSynchronizer";

// Table template engine
export {
  extractTemplateBlocks,
  stripTemplateBlocks,
  mergeTemplate,
  referencedVariables,
  templateIsSatisfied,
  parseTemplateFile,
  resolveCardTemplate,
} from "./services/templates";
export type {
  TemplateEngine,
  TemplateSide,
  TemplateField,
  ResolvedTemplateSet,
  ResolvedRender,
} from "./services/templates";
export { LegacySrMigrator } from "./services/migration/LegacySrMigrator";
export type {
  FsrsState,
  ClozeEntry,
  MigratedCard,
  MigrationFormat,
  ProcessOptions,
  ProcessResult,
  RenderOptions,
  RenderedFile,
  WholeNoteOptions,
} from "./services/migration/LegacySrMigrator";
export { SrHistoryImporter } from "./services/migration/SrHistoryImporter";
export type {
  MigrationProfileFsrs,
  MigrationDeckItem,
  HistoryDb,
} from "./services/migration/SrHistoryImporter";
export { AnkiCollectionParser } from "./services/migration/anki/AnkiCollectionParser";
export type { AnkiParseOptions } from "./services/migration/anki/AnkiCollectionParser";
export { AnkiSanitizer } from "./services/migration/anki/AnkiSanitizer";
export type {
  SanitizeResult,
  SanitizeOptions,
  HtmlToMarkdown,
} from "./services/migration/anki/AnkiSanitizer";
export { AnkiTemplateEngine } from "./services/migration/anki/AnkiTemplateEngine";
export type {
  AnkiTemplateData,
  AnkiTemplateResult,
  AnkiExtraField,
} from "./services/migration/anki/AnkiTemplateEngine";
export { AnkiTemplateExporter } from "./services/migration/anki/AnkiTemplateExporter";
export type { AnkiTemplateFile } from "./services/migration/anki/AnkiTemplateExporter";
export { AnkiOcclusionExtractor } from "./services/migration/anki/AnkiOcclusionExtractor";
export type { AnkiOcclusionResult } from "./services/migration/anki/AnkiOcclusionExtractor";
export {
  AnkiDeckRenderer,
  readAnkiEarlierRows,
  readAnkiPins,
  DEFAULT_ANKI_CARDS_PER_FILE,
} from "./services/migration/anki/AnkiDeckRenderer";
export type {
  AnkiEarlierRow,
  AnkiRenderOptions,
  AnkiRenderedDeck,
} from "./services/migration/anki/AnkiDeckRenderer";
export { AnkiHistoryImporter } from "./services/migration/anki/AnkiHistoryImporter";
export { ankiLibraryTitle, planAnkiLibraryPackages } from "./services/migration/anki/AnkiLibraryPackager";
export type { AnkiLibraryOptions, AnkiLibraryPackage } from "./services/migration/anki/AnkiLibraryPackager";
export { parseMediaManifest, isZstd } from "./services/migration/anki/AnkiMediaManifest";
export type {
  AnkiRevlogRow,
  AnkiDeckItem,
  AnkiHistoryDb,
  AnkiImportHistoryOptions,
} from "./services/migration/anki/AnkiHistoryImporter";
export type {
  AnkiModel,
  AnkiModelField,
  AnkiTemplate,
  AnkiDeckMeta,
  AnkiScheduling,
  AnkiParsedCard,
  AnkiParseResult,
  AnkiCardKind,
  AnkiTemplateRow,
} from "./services/migration/anki/AnkiTypes";
export * from "./services/HLC";
export type {
  SyncOpV1,
  SyncLogEntry,
  RateOp,
  DeckResetOp,
  CustomDeckResetOp,
  ProfileUpsertOp,
  ProfileDeleteOp,
  TagMappingUpsertOp,
  TagMappingDeleteOp,
  CustomDeckUpsertOp,
  CustomDeckDeleteOp,
  CustomDeckCardAddOp,
  CustomDeckCardRemoveOp,
  SessionStartOp,
  SessionProgressOp,
  SessionEndOp,
  AiSessionUpsertOp,
  AiStagedCardsUpsertOp,
  AiConceptsSaveOp,
  DirectoryDeckRemoveOp,
  ClientHelloOp,
  HistoryRelinkOp,
} from "./services/SyncLog.types";
export { KNOWN_OP_TYPES_V1 } from "./services/SyncLog.types";
export { applyOp } from "./services/SyncLog.handlers";
export {
  recoverReviewHistory,
  planHistoryLinks,
  relinkCardHistory,
  applyNewestLogState,
  restoreStrandedNewCards,
  forgetStrandedHistory,
  historyRelinkOps,
  MIN_MATCH_BACK_CHARS,
  HISTORY_RELINK_OP_LINKS,
} from "./services/ReviewHistoryRecovery";
export type {
  HistoryLink,
  HistoryLinkBasis,
  HistorySkipReason,
  PlannedHistoryLink,
  HistoryPlan,
  HistoryRecoveryResult,
  HistoryPlanOptions,
} from "./services/ReviewHistoryRecovery";
export { CARD_CHILD_STATEMENTS } from "./database/card-children";
export type { CardChildStatement } from "./database/card-children";
export { sessionName, sourceDisplayName } from "./services/ai/session-name";
export {
  MIN_PASSAGE_CHARS,
  MAX_PASSAGE_CHARS,
  passageFrom,
  passageSource,
} from "./services/ai/passage";
export type { PassageText } from "./services/ai/passage";

// AI refactoring
export { AiRefactoringService } from "./services/ai/AiRefactoringService";
export { createProvider } from "./services/ai/providers";
export {
  DECKS_PRO_DEFAULT_BASE_URL,
  DECKS_PRO_SITE_URL,
  PROVIDER_MODELS,
  DECKS_PRO_MODEL,
  DECKS_OCR,
  DECKS_CHAT,
  DECKS_GRADE,
  DECKS_CONCEPT_MAP,
  DECKS_OVERLAP,
  DECKS_EMBED,
  DECKS_CONCEPTS,
  DECKS_DOCUMENT_MAP,
  DECKS_CARD_REVIEW,
  DECKS_OCCLUSION,
} from "./services/ai/models";
export type { AiModelOption } from "./services/ai/models";
// AI generation
export { AiGenerationService } from "./services/ai/AiGenerationService";
export type {
  GenerateDebugInfo,
  GenerateHandlers,
  GenerateResult,
  GenerateRoundsRequest,
  GenerateChunkedRequest,
  GenerateChunkedResult,
  SourceChunk,
  WholeSource,
} from "./services/ai/AiGenerationService";
export { AiCardCheckService } from "./services/ai/AiCardCheckService";
export type { CardCheckJob, CardOutcome } from "./services/ai/AiCardCheckService";
export { checkBatchesFor, findingOf, mayBeWrong, suggestedCard } from "./services/ai/card-check";
export type { CardFinding, CheckBatch, CheckedCard, CheckSource } from "./services/ai/card-check";
export { NEEDS_LOOK_SQL, wordingOf, worthOf } from "./services/ai/quality-check";
export type { QualityFinding } from "./services/ai/quality-check";
export type { ChunkContext } from "./services/ai/document-context";
export {
  planChunks,
  shouldChunk,
  chunkLabel,
  ESTIMATED_PAGE_CHARS,
  CHUNK_MIN_PAGES,
  CHUNK_MIN_CHARS,
  type ChunkUnit,
  type PlannedChunk,
  type ChunkPlanOptions,
} from "./services/ai/chunks";
export {
  buildGenerationMessages,
  cardTypeOfForm,
  CARD_DELIMITER,
} from "./services/ai/generation-prompt";
export { parseGeneratedCards, GenerationStreamParser } from "./services/ai/card-markdown";
export type {
  GeneratedCard,
  GeneratedCardType,
  GenerationForm,
  GenerateRequest,
} from "./services/ai/generation-prompt";
export {
  buildHeaderParagraphCard,
  buildHeaderParagraphContent,
  buildTableContent,
  sourcePageNote,
  withSourcePage,
  headingHashes,
} from "./services/ai/compose";
export {
  formatPageList,
  gapPages,
  heatTone,
  pageHeat,
  summarizeHeat,
} from "./services/ai/coverage";
export type {
  PageHeatCell,
  PageHeatSummary,
  PageHeatTone,
} from "./services/ai/coverage";
export { generatedCardId, heldByOtherDecks, partitionAgainstDeck } from "./services/ai/dedup";
export { lexicalCandidates, overlapTokens, overlapCardFor } from "./services/ai/overlap";
export type { OverlapCandidate, OverlapCard } from "./services/ai/overlap";
export { AiMatchService, MATCH_CHUNK_SIZE } from "./services/ai/AiMatchService";
export type { DedupResult } from "./services/ai/dedup";
export {
  DISTRACTOR_CODES,
  RUBRIC_CODES,
  SCENARIO_CODES,
  isDistractorCode,
  isScenarioCode,
  buildCritiqueMessages,
  isRubricCode,
  parseVerdicts,
  settleVerdicts,
  isKeptOverFlag,
  serializeForCritique,
} from "./services/ai/critique-prompt";
export type {
  CardVerdict,
  CritiqueCard,
  CritiqueRequest,
  RubricCode,
  RubricVerdict,
} from "./services/ai/critique-prompt";
export {
  CHAT_SOURCE_CHARS,
  mapReading,
  rankUnits,
  readingLength,
  readingTerms,
} from "./services/ai/chat-reading";
export type { ChatRead, ChatReading, ReadingUnit } from "./services/ai/chat-reading";
export { citedCardNumbers, splitCitations, splitPageCitations } from "./services/ai/page-citations";
export {
  DECK_SOURCE_MAX_CARDS,
  MISSED_MOST_CARDS,
  askedDecks,
  cardDueLabel,
  cardListLine,
  cardPlace,
  cardStudyLine,
  citedCards,
  citedNumber,
  deckChatSource,
  deckKnownCards,
  deckOverviewSource,
  deckReadingUnits,
  deckReadLine,
  deckSourceCards,
  fromCardsLabel,
  missedMost,
  questionAboutCards,
  readDeckSource,
  renumberCards,
  unitsOfCards,
  withoutCardCitations,
} from "./services/ai/deck-source";
export type { AskedDeck, DeckSource, DeckSourceCard } from "./services/ai/deck-source";
export { NotebookHolds } from "./services/ai/notebook-holds";
export type { CitationPart, CitationSpan } from "./services/ai/page-citations";
export {
  VECTORS_SUFFIX,
  decodeVector,
  fuseOrders,
  fuseReadingOrder,
  pageKey,
  pageOrder,
  parseVectorFile,
  textKey,
  vectorCosine,
  vectorFileId,
  vectorFileIdOf,
  vectorFileName,
  vectorOrder,
  vectorRanking,
} from "./services/ai/reading-vectors";
export type { ReadingVectorFile, ReadingVectorSet, ReadingVectorStore, ReadingVectors } from "./services/ai/reading-vectors";
export {
  MAX_PAGE_IMAGES,
  PAGE_IMAGE_MAX_CHARS,
  PAGE_IMAGE_MIN_PATHS,
  pageDrawing,
  pdfPageImager,
  wantsPageImage,
} from "./services/ai/page-images";
export type { PageDrawing, PageImager, PdfDrawingOps } from "./services/ai/page-images";
export { EMBED_BATCH, QUERY_EMBED_TIMEOUT_MS, ReadingIndex, parseEmbedReply } from "./services/ai/ReadingIndex";
export type { EmbedReply, IndexedSource } from "./services/ai/ReadingIndex";
export { chatSource, chatVectorsId, embeddingTurnRanker, indexChatTurns } from "./services/ai/chat-memory";
export { AiChatService } from "./services/ai/AiChatService";
export type { ChatResult } from "./services/ai/AiChatService";
export {
  CHAT_CUSTOM_MAX,
  CHAT_HISTORY_TURNS,
  CHAT_MAX_IMAGES,
  CHAT_EARLIER_CHARS,
  CHAT_RECALLED_TURNS,
  DEFAULT_CHAT_ANSWERS,
  buildChatMessages,
  chatAnswerOptions,
  chatHistoryChars,
  keywordTurnRanker,
  selectChatHistory,
  deckForChat,
  isDefaultChatAnswers,
  parseChatAnswer,
  recentTurns,
  sourceHasCards,
  turnAnswerText,
} from "./services/ai/chat";
export type {
  AnswerGap,
  AnswerSource,
  ChatAnswer,
  ChatAnswerOptions,
  ChatHistory,
  ChatLength,
  ChatRequest,
  ChatStyle,
  ChatTurn,
  TurnRanker,
} from "./services/ai/chat";
export { AiConceptService } from "./services/ai/AiConceptService";
export type { ConceptResult, ConceptChunkHandlers } from "./services/ai/AiConceptService";
export {
  noteUnits,
  unitSource,
  unitLabel,
  textSourceKey,
  isPdfSourceKey,
  TEXT_SOURCE_PREFIX,
  type SourceUnit,
} from "./services/ai/source-units";
export { AiCritiqueService } from "./services/ai/AiCritiqueService";
export { AiGradingService } from "./services/ai/AiGradingService";
export {
  AiOcclusionService,
  OCCLUSION_IMAGE_EDGE,
  OCCLUSION_MASK_PAD,
  buildOcclusionPrompt,
  finishFoundMasks,
  parseOcclusionReply,
  parseOcclusionTerms,
} from "./services/ai/occlusion";
export type {
  BoxConvention,
  FinishMasksOptions,
  FoundMask,
  OcclusionFindMode,
  OcclusionFindRequest,
  OcclusionFindResult,
} from "./services/ai/occlusion";
export { parseGradeVerdicts } from "./services/ai/grading";
export type {
  CritiqueDebugInfo,
  CritiqueResult,
} from "./services/ai/AiCritiqueService";
export { INVALID_QUESTION_FIXES, fixActionFor, fixFields, fixInstructionFor, fixedCard, formatIssueSummary, isChatOrigin, isQuestionShaped, originForFix } from "./services/ai/fixes";
export {
  REPAIR_LAPSE_THRESHOLD,
  wantsRepair,
} from "./services/ai/repair";
export {
  clusterPages,
  missedPages,
  missesSectionCards,
  missesSessionPrompt,
  missesSummary,
  weakSections,
} from "./services/ai/exam-misses";
export type {
  AttemptMiss,
  WeakSection,
} from "./services/ai/exam-misses";
export {
  autoWeightByPages,
  isPlannable,
  blueprintTotal,
  clampSectionQuestions,
  mixFromPool,
  mixTotal,
  sectionHasNothingToLearn,
  scenarioSizes,
  SCENARIO_MIN_QUESTIONS,
  SCENARIO_MAX_QUESTIONS,
} from "./services/ai/exam-blueprint";
export type {
  BlueprintSection,
  QuestionMix,
} from "./services/ai/exam-blueprint";
export {
  buildConceptMessages,
  buildConceptRows,
  cardsForConcepts,
  cleanConcepts,
  conceptNeedle,
  conceptsByPage,
  conceptState,
  isCrammed,
  isFailingCard,
  CRAMMED_CODES,
  filterConceptRows,
  pageConceptTone,
  parseConcepts,
  tallyConcepts,
  unmatchedCards,
} from "./services/ai/concepts";
export type {
  ConceptCard,
  ConceptMapCard,
  ConceptCoverage,
  ConceptFilter,
  ConceptRequest,
  ConceptRow,
  ConceptState,
  ConceptTally,
  PageConceptTone,
  SourceConcept,
} from "./services/ai/concepts";
export {
  chapterSpans,
  countCoverage,
  coverageLevel,
  groupCoverage,
  pageSpans,
} from "./services/ai/coverage-groups";
export type {
  CoverageCount,
  CoverageGroup,
  CoverageLevel,
  CoverageSpan,
} from "./services/ai/coverage-groups";
export {
  allIds,
  chapterFacts,
  pickState,
  subtreeIds,
  togglePick,
} from "./services/ai/chapter-pick";
export type { ChapterFacts, PickState } from "./services/ai/chapter-pick";
export {
  buildMcqContent,
  buildMcqMarkdown,
  checkGeneratedMcq,
  checkedQuestionCount,
  isScenarioCard,
  scenarioBody,
} from "./services/ai/mcq";
export { SCENARIO_KEEP_FORM } from "./services/ai/prompts";
export type { McqCheck, McqProblem, StagedMcq, StagedScenario } from "./services/ai/mcq";
export {
  insertAfter,
  isRefinement,
  lastResultBlock,
  continuationCards,
  offersContinue,
  pruneBlocks,
  supersededIds,
  localRowId,
  nextRowCounter,
  roundsByTurn,
  roundSummary,
  threadFromTurns,
  turnsFromThread,
  isTurnBlock,
} from "./services/ai/thread";
export type { ThreadBlock, RoundSummary, SummaryRow } from "./services/ai/thread";
export {
  sourceKeyFor,
  notebookSources,
  primarySourceColumns,
  tickedSources,
  deckNotebookSource,
  isDeckSource,
  OVERVIEW_QUESTION_DECK,
  cardSourceKey,
  sourceTitle,
  studioDeckLine,
  studioSourcesOf,
  actionLabel,
  actionInstruction,
  actionCardType,
  actionForm,
  OVERVIEW_QUESTION,
  OVERVIEW_QUESTION_NO_CARDS,
  studioSets,
  chatItems,
  withoutChat,
  latestOverview,
  readLabel,
  setLabel,
  newTurnId,
  CHAT_SET_ID,
} from "./services/ai/notebook";
export type { StudioSet, StudioSetKind, ChatItem } from "./services/ai/notebook";
export {
  flagTally,
  hubTotals,
  keepRate,
  relativeAge,
} from "./services/ai/hub";
export type {
  HubTotals,
  RelativeUnit,
  SessionCounts,
} from "./services/ai/hub";
export type { CardOrigin, FixAction } from "./services/ai/fixes";
export { planAnchorLine } from "./utils/anchor-token-plan";
export type { AnchorLinePlan } from "./utils/anchor-token-plan";
export { DECKS_OVERVIEW, SPLIT_INSTRUCTION } from "./services/ai/prompts";
export {
  cardTypeFieldGuidance,
  parseProposed,
  parseSplitProposed,
} from "./services/ai/refactor-prompt";
export { AiError, REFACTOR_FIELD_KEYS } from "./services/ai/types";
export type {
  AiProviderId,
  AiProviderConfig,
  AiErrorCode,
  RefactorFieldSet,
  RefactorCardType,
  RefactorRequest,
  RefactorResult,
  RefactorProposal,
  RefactorDebugInfo,
  RefactorImage,
} from "./services/ai/types";
export type { HttpClient, HttpRequest, HttpResponse } from "./services/ai/HttpClient";
export { HttpStatusError } from "./services/ai/HttpClient";
export { stageLabel, SILENT_THINKING_MS, type GenerationStage } from "./services/ai/stages";
export { ThinkingBuffer, THINKING_CAP } from "./services/ai/thinking";
export {
  checkCardFormat,
  repairCardFormat,
  scanMath,
  maskCode,
  isInlineMathBody,
  MATH_BLOCK_RE,
  MATH_INLINE_RE,
  type FormatIssue,
  type FormatIssueKind,
  type FormatField,
  type FormatCard,
  type MathValidator,
  type MathSpan,
} from "./services/ai/format-check";
export type {
  AiProvider,
  ProviderCompleteRequest,
} from "./services/ai/providers/AiProvider";

// Utils
export {
  generateFlashcardId,
  generateOldFlashcardId,
  generateLegacyDeckScopedFlashcardId,
  generateDeckId,
  generateContentHash,
  generateDeckGroupId,
  generateClozeFlashcardId,
  generateReverseFlashcardId,
  generateCustomDeckId,
  generateCustomDeckCardId,
  generateSpatialFlashcardId,
  generateSpatialClozeFlashcardId,
  generateOcclusionV2FlashcardId,
  generateAnchorId,
  hash64,
} from "./utils/hash";
export { DeckIdCollisionError, assertDeckIdFree } from "./database/deck-id-collision";
export { foldDeckSpellings } from "./database/deck-spellings";
export { identityOf, wideContentId, type IdentityFields } from "./utils/content-identity";
export {
  DK_TOKEN_REGEX,
  isAnchorCommentBody,
  stripAnchorTokens,
  extractAnchorTokens,
  extractLineAnchors,
  findAnchorSpans,
  formatAnchorToken,
  headerBindingKey,
  clozeBindingKey,
  reverseBindingKey,
  titleBindingKey,
  titleClozeBindingKey,
  tableBindingKey,
  occlusionBindingKey,
  questionBindingKey,
  edgeBindingKey,
  nodeBindingKey,
  isIdValue,
  isIdKey,
  decodeAnchorValue,
  encodeAnchorValue,
  parseBindingKey,
  cardIdForKey,
} from "./utils/anchors";
export {
  blankClozeDeletions,
  editProse,
  hadOtherClozeNumbers,
  replaceClozeDeletions,
  scanClozeDeletions,
  keyedDeletionTexts,
  scanDeletionsByLine,
  scanLineDeletions,
  hasClozeDeletion,
} from "./utils/cloze-scanner";
export type { ClozeDeletion, LineDeletion } from "./utils/cloze-scanner";
export { decksWithCodeBlockClozes } from "./services/CodeBlockClozes";
export { fencedLines, findComments, replaceComments } from "./utils/comments";
export type { CommentSpan } from "./utils/comments";
export {
  AnchorUpgrader,
  CARD_IDENTITY_VERSION,
  dependsOnBinding,
  helloOp,
  MEMORY_MODEL_VERSION,
  readsIdTokens,
  schedulesFsrs7,
  type HelloCheck,
  olderDevices,
} from "./services/AnchorUpgrader";
export type { DeviceLog, UpgradeDeck } from "./services/AnchorUpgrader";
export { wantsReverseCards } from "./utils/frontmatter";
export { DEFAULT_REVERSE_TAG, hasReverseTag, isValidReverseTag, reverseTagFrom } from "./utils/reverse-tag";
export {
  carryBodyAnchors,
  carryRowToken,
  refitPackedValue,
  tableClozeSource,
} from "./utils/anchor-carry";
export type {
  AnchorValueKind,
  AnchorRole,
  AnchorToken,
  AnchorSpan,
  LineAnchor,
} from "./utils/anchors";
export {
  addCalendarDays,
  toLocalDateString,
  toLocalDateTimeString,
  getLocalDateSQL,
  getLocalHourSQL,
  getStudyDaySQL,
  studyDayKey,
  studyDayStart,
} from "./utils/date-utils";
export {
  buildBackupFilename,
  parseBackupFilename,
  backupTimestamp,
  backupTimeOfDay,
} from "./utils/backup-names";
export type { ParsedBackupName } from "./utils/backup-names";
export {
  parseSteps,
  validateLearningSteps,
  validateRelearningSteps,
  getDefaultLearningSteps,
  getDefaultRelearningSteps,
  formatStepInterval,
} from "./utils/step-parser";
export { yieldToUI, yieldEvery, processWithYielding } from "./utils/ui";
export { shouldShowReleaseNotes } from "./utils/release-notes";
export type { ReleaseNotesOptions } from "./utils/release-notes";
export {
  getTestDeckPath,
  getTestDeckContent,
  getTemplateShowcaseFolder,
  getTemplateShowcasePath,
  getTemplateShowcaseContent,
  getExamDeckPath,
  getExamDeckTag,
  getExamDeckFrontmatterTag,
  getExamDeckContent,
} from "./utils/test-deck";
export {
  hashPdf,
  hashImage,
  extractOutline,
  extractPageText,
  buildSectionContent,
  buildSectionPages,
  pageTextUsable,
  pageMarker,
  pageFromLabel,
  pagesForSelection,
  sectionsForSelection,
  chapterIdsForPages,
  type SelectedSection,
} from "./services/pdf/pdf";
export type {
  ChapterNode,
  PageText,
  PdfDoc,
  PdfPage,
  PdfParseMode,
  OcrRunner,
} from "./services/pdf/pdf";
export { PdfOcrCache } from "./services/pdf/PdfOcrCache";
export type {
  FileStore,
  PageRenderer,
  OcrProgress,
  OcrDebugEntry,
} from "./services/pdf/PdfOcrCache";
export { mapWithConcurrency } from "./utils/concurrency";
export {
  levenshteinSimilarity,
  levenshteinSimilarityAbove,
  levenshteinDistance,
  naturalCompare,
} from "./utils/string";
export { sortDeckList, filterByMinCount } from "./utils/deck-sort";
export {
  normalizeTag,
  ancestorTags,
  isUnderTag,
  matchesIgnore,
  pickDeckTag,
  flatTagsFor,
  studyTagsFor,
  pickProfileMapping,
  parseIgnoredTags,
  tagScopeFromSettings,
} from "./utils/deck-tags";
export type { TagScopeOptions } from "./utils/deck-tags";
export {
  buildDeckTree,
  filterDeckTree,
  sortDeckTree,
  flattenDeckTree,
  allBranchIds,
  directoryPackageRefOfNode,
} from "./utils/deck-tree";
export type {
  TreeKind,
  TreeSection,
  TreeNode,
  DeckTree,
  FlatRow,
  BuildDeckTreeInput,
  BranchCounts,
} from "./utils/deck-tree";
export {
  ALL_SCOPE,
  RECENT_SCOPES,
  buildScopeTree,
  findScope,
  scopeTrail,
  scopeDeckIds,
  scopeDisplayName,
  scopeLocation,
  searchScopes,
  rememberScope,
  scopeOfTreeNode,
  deckNamesOf,
  scopePickerGroups,
  scopePickerPath,
  keepScopeDecks,
  scopeSelection,
  scopeSize,
} from "./utils/stats-scope";
export { customScope, deckScope, isCustomSelection } from "./services/statistics-scope";
export type { CardScope, StatisticsSelection } from "./services/statistics-scope";
export type {
  ScopeKind,
  ScopeNode,
  ScopeTreeInput,
  ScopeRow,
  ScopeRowLabel,
  ScopeGroup,
  ScopePickerState,
} from "./utils/stats-scope";
export { MinHeap } from "./utils/min-heap";
export { formatTime, formatPace, formatByteSize } from "./utils/formatting";
export {
  splitTableLine,
  escapeTableCell,
  unescapeTableCell,
} from "./utils/markdown-table";
export { cardFieldDefs, fieldSetValue } from "./utils/card-fields";
export type { NoteAccess } from "./services/NoteAccess";
export { AnchorStamper } from "./services/AnchorStamper";
export {
  isReverseCardId,
  noteCardGroups,
  noteCardOf,
  type NoteCardGroup,
} from "./services/ReverseCards";
export type { StampOutcome } from "./services/AnchorStamper";
export {
  findBreadcrumbSection,
  findFlashcardLineInRange,
  findFlashcardLine,
  findFlashcardSegment,
  findHeadingBlock,
  type LineRange,
} from "./utils/source-navigator";
export type { CardFieldDef } from "./utils/card-fields";
export { CODE_CLOZE_CLOSE, CODE_CLOZE_OPEN, prepareClozeMath } from "./utils/clozeMath";
export { clozeActiveOrders, clozeLineOrders, clozeOrderRange, clozeSource, groupClozeRunByLine } from "./utils/cloze-lines";
export type { PreparedClozeMath } from "./utils/clozeMath";
export { toSpeechText } from "./utils/toSpeechText";
export type { ToSpeechOptions } from "./utils/toSpeechText";
export {
  DEFAULT_FIT_UPSCALE,
  actualSizeScale,
  canPan,
  clampView,
  dismissOpacity,
  doubleTapScale,
  dragDismisses,
  fitView,
  isAtFit,
  lightboxKey,
  onContent,
  panBy,
  pinchView,
  toggleZoom,
  viewportCentre,
  wheelGesture,
  zoomAt,
  zoomBox,
  zoomBy,
  zoomLimits,
} from "./utils/zoom-view";
export { ZoomGestures, type GesturePoint, type GestureResult } from "./utils/zoom-gestures";
export type {
  LightboxKey,
  PinchStart,
  WheelGesture,
  ZoomBox,
  ZoomLimits,
  ZoomPoint,
  ZoomSize,
  ZoomView,
} from "./utils/zoom-view";
export {
  SPLITTABLE,
  isSplittable,
  effectiveSplit,
  cardResultPatch,
  acceptAllStates,
  discardAllStates,
  setCardStatus,
  applyBatch,
} from "./utils/batch-refactor";
export type {
  BatchStatus,
  BatchCardState,
  ApplyCallbacks,
  ApplyResult,
} from "./utils/batch-refactor";

// Settings & i18n
export type { DecksSettings } from "./settings";
export { I18n } from "./i18n/I18n";
export { formatMessage, formatSegments } from "./i18n/message";
export type { MessageParams, MessageSegment } from "./i18n/message";
export { SUPPORTED_LANGUAGES } from "./i18n/locales";
export type { LanguageCode, LanguagePreference, Translations } from "./i18n/locales";
export {
  choiceCounts,
  choiceServes,
  lengthChoices,
  SESSION_STEPS,
  sessionStart,
  splitDue,
  typedNumber,
  type SessionCards,
  type SessionCardCounts,
  type SessionLimits,
  type SessionNumbers,
} from "./utils/session-choice";
export { splitBreadcrumb, titleMarkdown } from "./utils/title-markdown";
export {
  addReading,
  cardsCredits,
  creditDays,
  freeCreditsLow,
  ideaCredits,
  isShortOf,
  lectureCredits,
  lecturesFor,
  NOTHING_TO_READ,
  pagesCovered,
  pdfReading,
  photoReading,
  questionCredits,
  textReading,
  topicCredits,
} from "./services/ai/credits";
export type {
  CreditBalance,
  CreditDay,
  CreditEstimates,
  CreditGrant,
  CreditHistory,
  CreditSpend,
  CreditSpendKind,
  ReadingSize,
} from "./services/ai/credits";
