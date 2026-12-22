// Sync log op handlers.
//
// Each handler applies a remote device's op to the local DB. Three rules:
//
//   1. IDEMPOTENT: applying the same op twice must produce the same end state.
//      The journal_state table already gives us (deviceId, seq) uniqueness, so
//      the dispatch layer suppresses duplicates before we get here. Handlers
//      MUST still tolerate re-entry — partial failures can re-fire ops.
//
//   2. NEWER-WINS: for fields with cross-device contention (FSRS state,
//      profile config), compare the op's timestamp to local state and apply
//      only if the op is newer. review_logs are append-only and never compete.
//
//   3. NO BACKTRACKING: never undo a local op based on a stale remote op.
//      Out-of-order delivery is the common case; the wrong order must just
//      converge to the same final state across devices.

import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { ILogger as Logger } from "../database/DatabaseService.interface";
import type { SyncLogEntry } from "./SyncLog.types";
import { applyCardTags } from "./card-tags";
import { UPSERT_DECK_ARCHIVE_SQL } from "./deck-archive";
import { applyStudyGoal } from "./study-goal";
import { SQL_QUERIES } from "../database/schemas";
import { REMOVE_DIRECTORY_CONTENT_SQL, UPSERT_DIRECTORY_PROFILE_SETTINGS_SQL } from "./directory/DirectoryStore";
import { isDirectoryProfileId } from "./directory/profiles";
import { normalizeProfile } from "../algorithm/fsrs-weights";
import { parseNewCardOrder, type ReviewLog } from "../database/types";
import { applyNewestLogState, forgetStrandedHistory, relinkCardHistory } from "./ReviewHistoryRecovery";
import {
  aiConceptId,
  aiSessionValues,
  aiStagedCardValues,
} from "../database/ai-rows";

export type OpHandler = (
  db: IDatabaseService,
  sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
) => Promise<void>;

/**
 * Apply a single op to the local DB. Unknown op types are skipped with a
 * warning so a newer plugin version's ops don't break older clients.
 */
export async function applyOp(
  db: IDatabaseService,
  sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  const handler = HANDLERS[entry.o];
  if (!handler) {
    logger.debug(
      `SyncLog: no handler for op type "${entry.o}" from ${sourceDeviceId}; skipping`
    );
    return;
  }
  await handler(db, sourceDeviceId, entry, logger);
}

// Internal: dispatch table.
const HANDLERS: Partial<Record<SyncLogEntry["o"], OpHandler>> = {
  rate: handleRate,
  rate_undo: handleRateUndo,
  deck_reset: handleDeckReset,
  profile_upsert: handleProfileUpsert,
  profile_delete: handleProfileDelete,
  tag_mapping_upsert: handleTagMappingUpsert,
  tag_mapping_delete: handleTagMappingDelete,
  custom_deck_upsert: handleCustomDeckUpsert,
  custom_deck_delete: handleCustomDeckDelete,
  custom_deck_reset: handleCustomDeckReset,
  custom_deck_card_add: handleCustomDeckCardAdd,
  custom_deck_card_remove: handleCustomDeckCardRemove,
  session_start: handleSessionStart,
  session_progress: handleSessionProgress,
  session_end: handleSessionEnd,
  card_suspend: handleCardSuspend,
  card_unsuspend: handleCardUnsuspend,
  card_bury: handleCardBury,
  card_unbury: handleCardUnbury,
  card_reset: handleCardReset,
  history_relink: handleHistoryRelink,
  weight_set_upsert: handleWeightSetUpsert,
  exam_session_complete: handleExamSessionComplete,
  ai_session_upsert: handleAiSessionUpsert,
  ai_staged_cards_upsert: handleAiStagedCardsUpsert,
  ai_concepts_save: handleAiConceptsSave,
  directory_deck_remove: handleDirectoryDeckRemove,
  deck_archive: handleDeckArchive,
  study_goal: async (db, _sourceDeviceId, entry) => {
    if (entry.o === "study_goal") await applyStudyGoal(db, entry);
  },
  card_tags: async (db, _sourceDeviceId, entry) => {
    if (entry.o === "card_tags") await applyCardTags(db, entry);
  },
  directory_profile_settings: handleDirectoryProfileSettings,
  client_hello: async () => {},
};

/**
 * Apply a remote `rate` op:
 *   1. Insert the review_log row. The row's `id` is a UUID generated at the
 *      origin device, so duplicate inserts are impossible across devices and
 *      INSERT OR IGNORE semantics handle the rare same-device replay.
 *   2. Update the card's FSRS state IFF the remote review is newer than the
 *      local card's `modified`. Otherwise our local state already reflects a
 *      later op for this card (which we trust over the remote).
 *   3. If the card doesn't exist locally yet (likely: markdown not yet synced
 *      via vault), we still keep the review_log row — it will retroactively
 *      restore FSRS state via FlashcardSynchronizer's smart-restore path when
 *      the card materializes.
 */
async function handleRate(
  db: IDatabaseService,
  sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  if (entry.o !== "rate") return;
  const p = entry.p;

  const reviewLog: ReviewLog = {
    id: p.log.id,
    flashcardId: p.log.flashcardId,
    sessionId: p.log.sessionId ?? undefined,
    lastReviewedAt: p.log.lastReviewedAt,
    shownAt: p.log.shownAt ?? undefined,
    reviewedAt: p.log.reviewedAt,
    rating: p.log.rating as 1 | 2 | 3 | 4,
    ratingLabel: p.log.ratingLabel,
    timeElapsedMs: p.log.timeElapsedMs ?? undefined,
    oldState: p.log.oldState,
    oldRepetitions: p.log.oldRepetitions,
    oldLapses: p.log.oldLapses,
    oldStability: p.log.oldStability,
    oldDifficulty: p.log.oldDifficulty,
    newState: p.log.newState,
    newRepetitions: p.log.newRepetitions,
    newLapses: p.log.newLapses,
    newStability: p.log.newStability,
    newDifficulty: p.log.newDifficulty,
    oldIntervalMinutes: p.log.oldIntervalMinutes,
    newIntervalMinutes: p.log.newIntervalMinutes,
    oldDueAt: p.log.oldDueAt,
    newDueAt: p.log.newDueAt,
    elapsedDays: p.log.elapsedDays,
    retrievability: p.log.retrievability,
    requestRetention: p.log.requestRetention,
    profile: p.log.profile,
    maximumIntervalDays: p.log.maximumIntervalDays,
    minMinutes: p.log.minMinutes,
    fsrsWeightsVersion: p.log.fsrsWeightsVersion,
    schedulerVersion: p.log.schedulerVersion,
    noteModelId: p.log.noteModelId ?? undefined,
    cardTemplateId: p.log.cardTemplateId ?? undefined,
    contentHash: p.log.contentHash ?? undefined,
    client: p.log.client ?? undefined,
    fsrsWeightSetId: p.log.fsrsWeightSetId ?? null,
  };

  // Step 1: log row. insertReviewLog uses INSERT INTO with the caller's id;
  // a same-id replay will throw (PRIMARY KEY conflict). Wrap to swallow.
  try {
    const exists = await db.reviewLogExists(reviewLog.id);
    if (!exists) {
      await db.insertReviewLog(reviewLog);
    }
  } catch (error) {
    logger.debug(
      `SyncLog rate: insertReviewLog failed for ${reviewLog.id}; likely duplicate, continuing`,
      error
    );
  }

  // Step 2: card FSRS state, only if remote is newer than local.
  const localCard = await db.getFlashcardById(p.c);
  if (!localCard) {
    logger.debug(
      `SyncLog rate from ${sourceDeviceId}: card ${p.c} not yet on this device; log row preserved for later restore`
    );
    return;
  }
  if (localCard.modified >= p.log.reviewedAt) {
    logger.debug(
      `SyncLog rate from ${sourceDeviceId}: local card ${p.c} modified ${localCard.modified} >= remote reviewedAt ${p.log.reviewedAt}; keeping local`
    );
    return;
  }

  await db.updateFlashcard(p.c, {
    state: p.state,
    dueDate: p.due,
    interval: p.interval,
    repetitions: p.rep,
    difficulty: p.d,
    stability: p.st,
    lapses: p.lap,
    lastReviewed: p.lastReviewed,
    modified: p.log.reviewedAt,
  });
}

/**
 * Apply a remote `rate_undo` op:
 *   1. Look up the referenced review_log row locally.
 *   2. If the card still exists AND its `modified` matches the log's
 *      `reviewedAt`, revert the FSRS state from oldState/oldDueAt/etc.
 *      The modified-match guard prevents trampling a CONCURRENT rate that
 *      a different device did against the same card after the original
 *      rate but before the undo arrived — that newer rate's state is
 *      still the right answer.
 *   3. Delete the log row.
 *
 * Tolerates "log not found locally" silently: this happens when the
 * original `rate` op was cancelled before flushing on the source device
 * (cleanest outcome — nothing leaked out) or hasn't reached us yet.
 * The seq-ordered apply within a single source guarantees the matching
 * rate is processed first when it WAS flushed, so this is rare in practice.
 */
async function handleRateUndo(
  db: IDatabaseService,
  sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  if (entry.o !== "rate_undo") return;
  const { logId } = entry.p;

  const log = await db.getReviewLogById(logId);
  if (!log) {
    logger.debug(
      `SyncLog rate_undo from ${sourceDeviceId}: log ${logId} not found locally; nothing to revert`
    );
    return;
  }

  const card = await db.getFlashcardById(log.flashcardId);
  if (card && card.modified === log.reviewedAt) {
    await db.updateFlashcard(card.id, {
      state: log.oldState,
      dueDate: log.oldDueAt,
      interval: log.oldIntervalMinutes,
      repetitions: log.oldRepetitions,
      difficulty: log.oldDifficulty,
      stability: log.oldStability,
      lapses: log.oldLapses,
      lastReviewed: log.lastReviewedAt || null,
      // Reuse reviewedAt as the new modified. Same value as before — no
      // false "newer" signal for cross-device merge. The next sync only
      // touches this card if someone explicitly modifies it after.
      modified: log.reviewedAt,
    });
  } else if (card) {
    logger.debug(
      `SyncLog rate_undo from ${sourceDeviceId}: card ${log.flashcardId} modified ${card.modified} no longer matches log ${log.reviewedAt}; keeping newer state, just deleting log row`
    );
  }

  await db.deleteReviewLogById(logId);
}

/**
 * Apply a remote `deck_reset` op: bulk-wipe progress for every card in the
 * deck the user reset. The resetAt timestamp serves as a wall-clock cutoff
 * so a concurrent-rate scenario survives correctly:
 *   - Logs / sessions with timestamp <= resetAt are deleted.
 *   - Cards whose `modified` <= resetAt are reset to "new" state.
 *   - Cards modified AFTER resetAt are left alone (someone else's newer
 *     rate from a different device beat the reset).
 *
 * The receiver doesn't need a card-id list — it looks up its own
 * flashcards-for-deck and applies the cutoff filter locally.
 */
/**
 * Apply a remote directory-deck removal. An import made after `at` on this
 * device wins; otherwise the deck is tombstoned and its rows dropped.
 */
async function handleDirectoryDeckRemove(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  if (entry.o !== "directory_deck_remove") return;
  const { deckId, at } = entry.p;
  try {
    const rows = await db.querySql<{ modified: string; removed_at: string | null }>(
      "SELECT modified, removed_at FROM directory_decks WHERE id = ?",
      [deckId],
      { asObject: true }
    );
    const current = rows[0];
    if (!current || current.removed_at !== null || current.modified >= at) return;
    await db.executeSql("UPDATE directory_decks SET removed_at = ?, modified = ? WHERE id = ?", [at, at, deckId]);
    for (const sql of REMOVE_DIRECTORY_CONTENT_SQL) await db.executeSql(sql, [deckId]);
  } catch (error) {
    logger.debug(`SyncLog: directory_deck_remove for ${deckId} not applied`, error);
  }
}

async function handleDeckArchive(db: IDatabaseService, _sourceDeviceId: string, entry: SyncLogEntry): Promise<void> {
  if (entry.o !== "deck_archive") return;
  await db.executeSql(UPSERT_DECK_ARCHIVE_SQL, [entry.p.deckId, entry.p.archivedAt, entry.p.at]);
}

async function handleDirectoryProfileSettings(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  if (entry.o !== "directory_profile_settings") return;
  const { profileId, settings, modified } = entry.p;
  try {
    await db.executeSql(UPSERT_DIRECTORY_PROFILE_SETTINGS_SQL, [profileId, settings, modified]);
    await db.materialiseDirectoryDecks();
  } catch (error) {
    logger.debug(`SyncLog: directory_profile_settings for ${profileId} not applied`, error);
  }
}

async function handleDeckReset(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  if (entry.o !== "deck_reset") return;
  const { deckId, resetAt } = entry.p;

  // Wipe logs whose review predates the reset.
  await db.executeSql(
    `DELETE FROM review_logs
     WHERE flashcard_id IN (SELECT id FROM flashcards WHERE deck_id = ?)
       AND reviewed_at <= ?`,
    [deckId, resetAt]
  );

  // Wipe sessions started before the reset.
  await db.executeSql(
    `DELETE FROM review_sessions
     WHERE deck_id = ? AND started_at <= ?`,
    [deckId, resetAt]
  );

  // Reset cards whose state hasn't been touched by a newer rate.
  await db.executeSql(
    `UPDATE flashcards
     SET state = 'new',
         due_date = ?,
         interval = 0,
         repetitions = 0,
         difficulty = 5.0,
         stability = 0,
         lapses = 0,
         last_reviewed = NULL,
         modified = ?
     WHERE deck_id = ? AND modified <= ?`,
    [resetAt, resetAt, deckId, resetAt]
  );
  const reset = await db.querySql<{ id: string }>(
    "SELECT id FROM flashcards WHERE deck_id = ? AND modified = ?",
    [deckId, resetAt],
    { asObject: true }
  );
  await forgetStrandedHistory(db, reset.map((row) => row.id), resetAt);

  logger.debug(`SyncLog deck_reset: deck=${deckId} cutoff=${resetAt} applied`);
}

/**
 * Apply a remote `custom_deck_reset` op. Same cutoff semantics as
 * deck_reset, but the card set is derived from the custom deck's
 * membership (manual type) or its filter definition (filter type).
 *
 * For filter-type custom decks, the cards reset are whatever the filter
 * matches on THIS device at apply time — same logical scope as
 * BaseDatabaseService.resetCustomDeckProgress.
 */
async function handleCustomDeckReset(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  if (entry.o !== "custom_deck_reset") return;
  const { customDeckId, resetAt } = entry.p;

  // If the custom deck doesn't exist locally (e.g. tombstoned, or its
  // upsert op hasn't arrived yet), there's nothing to reset. The op was
  // applied per journal_state, so we move on — if the deck materializes
  // later via a custom_deck_upsert op, it'll arrive in its post-reset
  // state from the source device anyway.
  const deck = await db.getCustomDeckById(customDeckId);
  if (!deck) {
    logger.debug(
      `SyncLog custom_deck_reset: deck ${customDeckId} not present locally; skipping`
    );
    return;
  }

  // Identify the card set the same way the local resetCustomDeckProgress
  // does it: filter decks evaluate the filter; manual decks read the
  // junction table.
  let cardIds: string[];
  if (deck.deckType === "filter" && deck.filterDefinition) {
    cardIds = await db.getFlashcardIdsForCustomDeck(customDeckId);
  } else {
    cardIds = await db.getFlashcardIdsForCustomDeck(customDeckId);
  }
  if (cardIds.length === 0) return;

  // Bulk-delete logs and reset cards in scope, both gated by the cutoff.
  const placeholders = cardIds.map(() => "?").join(", ");

  await db.executeSql(
    `DELETE FROM review_logs
     WHERE flashcard_id IN (${placeholders})
       AND reviewed_at <= ?`,
    [...cardIds, resetAt]
  );

  await db.executeSql(
    `UPDATE flashcards
     SET state = 'new',
         due_date = ?,
         interval = 0,
         repetitions = 0,
         difficulty = 5.0,
         stability = 0,
         lapses = 0,
         last_reviewed = NULL,
         modified = ?
     WHERE id IN (${placeholders}) AND modified <= ?`,
    [resetAt, resetAt, ...cardIds, resetAt]
  );
  await forgetStrandedHistory(db, await resetBy(db, cardIds, resetAt), resetAt);

  logger.debug(
    `SyncLog custom_deck_reset: deck=${customDeckId} cutoff=${resetAt} cards=${cardIds.length} applied`
  );
}

// ---------- Profiles ------------------------------------------------------

/**
 * Upsert a profile (create or update). Newer-wins by effective timestamp
 * COALESCE(deleted_at, modified). Direct SQL because the public createProfile
 * throws on duplicate id/name — sync-log replay is a different domain than
 * user-driven CRUD.
 */
async function handleProfileUpsert(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "profile_upsert") return;
  const p = entry.p;
  // Package profiles are built on each device from the package, never synced.
  if (isDirectoryProfileId(p.id)) return;
  // Ops from clients that predate the field keep the stored order.
  const newCardOrder = p.newCardOrder === undefined ? null : parseNewCardOrder(p.newCardOrder);
  const clozeGroupByLine = p.clozeGroupByLine === undefined ? null : p.clozeGroupByLine ? 1 : 0;
  const inlineCards = p.inlineCardsEnabled === undefined ? null : p.inlineCardsEnabled ? 1 : 0;
  const groupDailyLimits = p.groupDailyLimits === undefined ? null : p.groupDailyLimits ? 1 : 0;
  const buryRelatedCards = p.buryRelatedCards === undefined ? null : p.buryRelatedCards ? 1 : 0;
  await db.executeSql(
    `INSERT INTO deckprofiles (
       id, name,
       has_new_cards_limit_enabled, new_cards_per_day,
       has_review_cards_limit_enabled, review_cards_per_day,
       header_level, extra_header_levels, review_order,
       learning_steps, relearning_steps,
       fsrs_request_retention, fsrs_profile,
       cloze_enabled, cloze_show_context,
       exam_enabled, exam_settings,
       tts_voice, tts_rate, tts_lang,
       is_default, created, modified, deleted_at, new_card_order, cloze_group_by_line, inline_cards, group_daily_limits, bury_related_cards
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, COALESCE(?, 'created'), COALESCE(?, 0), COALESCE(?, 0), COALESCE(?, 0), COALESCE(?, 0))
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       has_new_cards_limit_enabled = excluded.has_new_cards_limit_enabled,
       new_cards_per_day = excluded.new_cards_per_day,
       has_review_cards_limit_enabled = excluded.has_review_cards_limit_enabled,
       review_cards_per_day = excluded.review_cards_per_day,
       header_level = excluded.header_level,
       extra_header_levels = excluded.extra_header_levels,
       review_order = excluded.review_order,
       learning_steps = excluded.learning_steps,
       relearning_steps = excluded.relearning_steps,
       fsrs_request_retention = excluded.fsrs_request_retention,
       fsrs_profile = excluded.fsrs_profile,
       cloze_enabled = excluded.cloze_enabled,
       cloze_show_context = excluded.cloze_show_context,
       exam_enabled = excluded.exam_enabled,
       exam_settings = excluded.exam_settings,
       tts_voice = excluded.tts_voice,
       tts_rate = excluded.tts_rate,
       tts_lang = excluded.tts_lang,
       new_card_order = COALESCE(?, deckprofiles.new_card_order),
       cloze_group_by_line = COALESCE(?, deckprofiles.cloze_group_by_line),
       inline_cards = COALESCE(?, deckprofiles.inline_cards),
       group_daily_limits = COALESCE(?, deckprofiles.group_daily_limits),
       bury_related_cards = COALESCE(?, deckprofiles.bury_related_cards),
       is_default = excluded.is_default,
       modified = excluded.modified,
       deleted_at = NULL
     WHERE excluded.modified > COALESCE(deckprofiles.deleted_at, deckprofiles.modified)`,
    [
      p.id,
      p.name,
      p.hasNewCardsLimitEnabled ? 1 : 0,
      p.newCardsPerDay,
      p.hasReviewCardsLimitEnabled ? 1 : 0,
      p.reviewCardsPerDay,
      p.headerLevel,
      JSON.stringify(p.extraHeaderLevels ?? []),
      p.reviewOrder,
      p.learningSteps,
      p.relearningSteps,
      p.fsrsRequestRetention,
      normalizeProfile(p.fsrsProfile),
      p.clozeEnabled ? 1 : 0,
      p.clozeShowContext,
      p.examEnabled ? 1 : 0,
      JSON.stringify(p.examSettings ?? {}),
      p.ttsVoice ?? null,
      p.ttsRate ?? null,
      p.ttsLang ?? null,
      p.isDefault ? 1 : 0,
      p.created,
      p.modified,
      newCardOrder,
      clozeGroupByLine,
      inlineCards,
      groupDailyLimits,
      buryRelatedCards,
      newCardOrder,
      clozeGroupByLine,
      inlineCards,
      groupDailyLimits,
      buryRelatedCards,
    ]
  );
}

async function handleProfileDelete(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "profile_delete") return;
  if (isDirectoryProfileId(entry.p.id)) return;
  // is_default = 0 guard mirrors the public deleteProfile rule: the DEFAULT
  // profile is never tombstoned, even if a remote op claims to delete it.
  await db.executeSql(
    `UPDATE deckprofiles
     SET deleted_at = ?, modified = ?
     WHERE id = ?
       AND is_default = 0
       AND (deleted_at IS NULL OR deleted_at < ?)`,
    [entry.p.deletedAt, entry.p.deletedAt, entry.p.id, entry.p.deletedAt]
  );
}

// ---------- Trained FSRS weight sets -------------------------------------

/**
 * Upsert a trained weight set (also applies soft-deletes via deletedAt). Rows are
 * immutable apart from `modified`/`deleted_at`, so newer-wins by `modified`.
 */
async function handleWeightSetUpsert(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "weight_set_upsert") return;
  const p = entry.p;
  await db.executeSql(
    `INSERT INTO fsrs_weight_sets (
       id, weights, trained_at, reviews_trained, cards_trained,
       before_log_loss, after_log_loss, steps, duration_ms, weights_version,
       created, modified, deleted_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       modified = excluded.modified,
       deleted_at = excluded.deleted_at
     WHERE excluded.modified > fsrs_weight_sets.modified`,
    [
      p.id,
      p.weights,
      p.trainedAt,
      p.reviewsTrained,
      p.cardsTrained,
      p.beforeLogLoss,
      p.afterLogLoss,
      p.steps,
      p.durationMs,
      p.weightsVersion,
      p.created,
      p.modified,
      p.deletedAt,
    ]
  );
}

// ---------- Tag mappings -------------------------------------------------

async function handleTagMappingUpsert(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "tag_mapping_upsert") return;
  const { id, profileId, tag, created } = entry.p;

  // Conflicts can arise on PK (id) or UNIQUE(tag) — at most two rows. Both
  // ON CONFLICT(id) and ON CONFLICT(tag) cannot coexist in one UPSERT, so we
  // resolve them in JS with a single SELECT, then DELETE+INSERT under the
  // outer transaction (see SyncLog.applyPending). Effective timestamp uses
  // deleted_at if present (tombstone) else created.
  const conflicts = await db.querySql<{
    id: string;
    created: string;
    deleted_at: string | null;
  }>(
    `SELECT id, created, deleted_at FROM profile_tag_mappings WHERE id = ? OR tag = ?`,
    [id, tag],
    { asObject: true }
  );

  for (const row of conflicts) {
    const effective = row.deleted_at ?? row.created;
    if (created <= effective) return;
  }

  if (conflicts.length > 0) {
    await db.executeSql(
      `DELETE FROM profile_tag_mappings WHERE id = ? OR tag = ?`,
      [id, tag]
    );
  }
  await db.executeSql(
    `INSERT INTO profile_tag_mappings (id, profile_id, tag, created, deleted_at)
     VALUES (?, ?, ?, ?, NULL)`,
    [id, profileId, tag, created]
  );
}

async function handleTagMappingDelete(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "tag_mapping_delete") return;
  await db.executeSql(
    `UPDATE profile_tag_mappings
     SET deleted_at = ?
     WHERE id = ?
       AND (deleted_at IS NULL OR deleted_at < ?)`,
    [entry.p.deletedAt, entry.p.id, entry.p.deletedAt]
  );
}

// ---------- Custom decks --------------------------------------------------

async function handleCustomDeckUpsert(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "custom_deck_upsert") return;
  const p = entry.p;
  await db.executeSql(SQL_QUERIES.RELEASE_DELETED_CUSTOM_DECK_NAME, [p.name, p.id]);
  await db.executeSql(
    `INSERT INTO custom_decks (id, name, deck_type, filter_definition, last_reviewed, created, modified, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       deck_type = excluded.deck_type,
       filter_definition = excluded.filter_definition,
       last_reviewed = excluded.last_reviewed,
       modified = excluded.modified,
       deleted_at = NULL
     WHERE excluded.modified > COALESCE(custom_decks.deleted_at, custom_decks.modified)`,
    [p.id, p.name, p.deckType, p.filterDefinition, p.lastReviewed, p.created, p.modified]
  );
}

async function handleCustomDeckDelete(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "custom_deck_delete") return;
  await db.executeSql(
    `UPDATE custom_decks
     SET deleted_at = ?, modified = ?
     WHERE id = ?
       AND (deleted_at IS NULL OR deleted_at < ?)`,
    [entry.p.deletedAt, entry.p.deletedAt, entry.p.id, entry.p.deletedAt]
  );
}

// ---------- Custom deck card memberships ----------------------------------

/**
 * Add a card to a custom deck. Honors local tombstones — if the pair was
 * previously removed and that tombstone's HLC dominates this op's HLC, we
 * silently no-op so a stale "add" can't undo a recent "remove".
 *
 * The op's HLC isn't carried inside the payload, but applyPending updates
 * the journal_state high-water mark with the op's HLC; here we compare the
 * created timestamp against any tombstone's removed_at_hlc serialized form.
 * For Day 6 we use a simpler heuristic: if the tombstone exists, skip the
 * insert. Day 7 polish: parse HLC tuples and pick the genuinely-later one.
 */
async function handleCustomDeckCardAdd(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  if (entry.o !== "custom_deck_card_add") return;
  const p = entry.p;

  const tombstoneRows = (await db.querySql(
    "SELECT 1 FROM custom_deck_card_tombstones WHERE custom_deck_id = ? AND flashcard_id = ?",
    [p.customDeckId, p.flashcardId]
  )) as Array<[number]>;
  if (tombstoneRows.length > 0) return;

  // FK precheck: the junction table requires both rows to exist. Vault sync
  // (markdown) is independent of the sync log (DB-only state), so the
  // flashcard may not yet be in our local DB when this op arrives. Skip
  // silently — the user can re-add the card after the markdown materializes,
  // and the next applyPending replay (if any) will fire idempotently.
  const cardExists = (await db.querySql(
    "SELECT 1 FROM flashcards WHERE id = ?",
    [p.flashcardId]
  )) as Array<[number]>;
  if (cardExists.length === 0) {
    logger.debug(
      `SyncLog custom_deck_card_add: flashcard ${p.flashcardId} not yet on this device; skipping`
    );
    return;
  }
  const deckExists = (await db.querySql(
    "SELECT 1 FROM custom_decks WHERE id = ? AND deleted_at IS NULL",
    [p.customDeckId]
  )) as Array<[number]>;
  if (deckExists.length === 0) {
    logger.debug(
      `SyncLog custom_deck_card_add: custom deck ${p.customDeckId} missing or tombstoned; skipping`
    );
    return;
  }

  await db.executeSql(
    `INSERT OR IGNORE INTO custom_deck_cards (id, custom_deck_id, flashcard_id, created)
     VALUES (?, ?, ?, ?)`,
    [`${p.customDeckId}::${p.flashcardId}`, p.customDeckId, p.flashcardId, p.created]
  );
}

async function handleCustomDeckCardRemove(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "custom_deck_card_remove") return;
  const p = entry.p;
  // Record the tombstone first so a concurrent add from another source
  // is filtered out on apply.
  await db.executeSql(
    `INSERT INTO custom_deck_card_tombstones (custom_deck_id, flashcard_id, removed_at_hlc)
     VALUES (?, ?, ?)
     ON CONFLICT(custom_deck_id, flashcard_id) DO UPDATE SET
       removed_at_hlc = excluded.removed_at_hlc
     WHERE excluded.removed_at_hlc > custom_deck_card_tombstones.removed_at_hlc`,
    [p.customDeckId, p.flashcardId, p.removedAt]
  );
  await db.executeSql(
    `DELETE FROM custom_deck_cards
     WHERE custom_deck_id = ? AND flashcard_id = ?`,
    [p.customDeckId, p.flashcardId]
  );
}

// ---------- Sessions ------------------------------------------------------

/**
 * Start a session. INSERT OR IGNORE — replay is a no-op since session ids
 * are UUIDs that don't collide across devices.
 */
/**
 * Apply a completed exam attempt: answers first, session row last (the
 * session row is the commit marker), all INSERT OR IGNORE — replays and
 * merges union by id. Answer ids/created are derived from the session so
 * every device materializes byte-identical rows.
 */
async function handleExamSessionComplete(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "exam_session_complete") return;
  const { session, answers } = entry.p;
  for (const answer of answers) {
    await db.executeSql(
      `INSERT OR IGNORE INTO exam_answers
         (id, session_id, flashcard_id, ordinal, question_type, grading_method,
          prompt, correct_answer, given_answer, is_correct, time_ms, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${session.id}:${answer.ordinal}`,
        session.id,
        answer.flashcardId,
        answer.ordinal,
        answer.questionType,
        answer.gradingMethod,
        answer.prompt,
        answer.correctAnswer,
        answer.givenAnswer,
        answer.isCorrect ? 1 : 0,
        answer.timeMs ?? null,
        session.created,
      ]
    );
  }
  await db.executeSql(
    `INSERT OR IGNORE INTO exam_sessions
       (id, deck_key, deck_kind, started_at, ended_at, config_json,
        question_count, correct_count, score_pct, passed, duration_ms, created)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      session.id,
      session.deckKey,
      session.deckKind,
      session.startedAt,
      session.endedAt,
      session.configJson,
      session.questionCount,
      session.correctCount,
      session.scorePct,
      session.passed ? 1 : 0,
      session.durationMs,
      session.created,
    ]
  );
}

async function handleSessionStart(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "session_start") return;
  const p = entry.p;
  await db.executeSql(
    `INSERT OR IGNORE INTO review_sessions
       (id, deck_id, started_at, ended_at, goal_total, done_unique)
     VALUES (?, ?, ?, NULL, ?, 0)`,
    [p.id, p.deckId, p.startedAt, p.goalTotal]
  );
}

/**
 * Update a session's progress. Newer-wins: only bump doneUnique if the
 * incoming count is higher (a session's progress only ever monotonically
 * grows; this also guards against stale ops replayed out of order).
 */
async function handleSessionProgress(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "session_progress") return;
  await db.executeSql(
    `UPDATE review_sessions
     SET done_unique = ?
     WHERE id = ? AND done_unique < ?`,
    [entry.p.doneUnique, entry.p.id, entry.p.doneUnique]
  );
}

async function handleSessionEnd(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "session_end") return;
  await db.executeSql(
    `UPDATE review_sessions
     SET ended_at = ?
     WHERE id = ? AND (ended_at IS NULL OR ended_at < ?)`,
    [entry.p.endedAt, entry.p.id, entry.p.endedAt]
  );
}

// ---------- Card state overlays (suspend / bury / reset) ------------------
//
// Durable state lives in card_state_overlays, keyed by its own `modified`
// that only state changes touch. Each op upserts the overlay only if newer
// (stale remote ops lose to fresher local state), then unconditionally
// mirrors the overlay onto the flashcards cache columns — the mirror is
// idempotent, never bumps flashcards.modified, and re-asserts state even
// when a bulk row merge has clobbered the cache.

async function mirrorOverlayToFlashcard(
  db: IDatabaseService,
  cardId: string
): Promise<void> {
  await db.executeSql(
    `UPDATE flashcards
     SET suspended_at = (SELECT suspended_at FROM card_state_overlays WHERE flashcard_id = flashcards.id),
         buried_until = (SELECT buried_until FROM card_state_overlays WHERE flashcard_id = flashcards.id)
     WHERE id = ? AND id IN (SELECT flashcard_id FROM card_state_overlays)`,
    [cardId]
  );
}

async function handleCardSuspend(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "card_suspend") return;
  await db.executeSql(
    `INSERT INTO card_state_overlays (flashcard_id, suspended_at, buried_until, modified)
     VALUES (?, ?, NULL, ?)
     ON CONFLICT(flashcard_id) DO UPDATE SET
       suspended_at = excluded.suspended_at,
       modified = excluded.modified
     WHERE excluded.modified > card_state_overlays.modified`,
    [entry.p.c, entry.p.at, entry.p.at]
  );
  await mirrorOverlayToFlashcard(db, entry.p.c);
}

async function handleCardUnsuspend(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "card_unsuspend") return;
  await db.executeSql(
    `INSERT INTO card_state_overlays (flashcard_id, suspended_at, buried_until, modified)
     VALUES (?, NULL, NULL, ?)
     ON CONFLICT(flashcard_id) DO UPDATE SET
       suspended_at = NULL,
       modified = excluded.modified
     WHERE excluded.modified > card_state_overlays.modified`,
    [entry.p.c, entry.p.at]
  );
  await mirrorOverlayToFlashcard(db, entry.p.c);
}

async function handleCardBury(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "card_bury") return;
  await db.executeSql(
    `INSERT INTO card_state_overlays (flashcard_id, suspended_at, buried_until, modified)
     VALUES (?, NULL, ?, ?)
     ON CONFLICT(flashcard_id) DO UPDATE SET
       buried_until = excluded.buried_until,
       modified = excluded.modified
     WHERE excluded.modified > card_state_overlays.modified`,
    [entry.p.c, entry.p.until, entry.p.at]
  );
  await mirrorOverlayToFlashcard(db, entry.p.c);
}

async function handleCardUnbury(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "card_unbury") return;
  await db.executeSql(
    `INSERT INTO card_state_overlays (flashcard_id, suspended_at, buried_until, modified)
     VALUES (?, NULL, NULL, ?)
     ON CONFLICT(flashcard_id) DO UPDATE SET
       buried_until = NULL,
       modified = excluded.modified
     WHERE excluded.modified > card_state_overlays.modified`,
    [entry.p.c, entry.p.at]
  );
  await mirrorOverlayToFlashcard(db, entry.p.c);
}

/** Of these cards, the ones a reset at `at` actually reset (it stamps `modified`). */
async function resetBy(db: IDatabaseService, cardIds: readonly string[], at: string): Promise<string[]> {
  const reset: string[] = [];
  for (let i = 0; i < cardIds.length; i += 400) {
    const chunk = cardIds.slice(i, i + 400);
    const rows = await db.querySql<{ id: string }>(
      `SELECT id FROM flashcards WHERE id IN (${chunk.map(() => "?").join(",")}) AND modified = ?`,
      [...chunk, at],
      { asObject: true }
    );
    reset.push(...rows.map((row) => row.id));
  }
  return reset;
}

/**
 * Apply a remote `history_relink`: move each link's stranded rows unless its old id is a
 * live card here, then let the card take the newest review. Never throws.
 */
async function handleHistoryRelink(
  db: IDatabaseService,
  sourceDeviceId: string,
  entry: SyncLogEntry,
  logger: Logger
): Promise<void> {
  if (entry.o !== "history_relink") return;
  const { links, at } = entry.p;
  for (const link of links) {
    if (link.from === link.c) continue;
    try {
      await relinkCardHistory(db, { from: link.from, to: link.c }, at);
      await applyNewestLogState(db, link.c, at);
    } catch (error) {
      logger.debug(`SyncLog history_relink from ${sourceDeviceId}: ${link.from} not moved`, error);
    }
  }
}

/**
 * Apply a remote `card_reset` op. Destructive — mirrors handleDeckReset
 * scoped to one flashcard:
 *   - Delete review_logs for the card whose timestamp predates the reset.
 *   - Reset the card's FSRS state IFF the local `modified` is older than
 *     the reset's `at`. Newer concurrent rates from other devices win.
 *   - Clear the suspend/bury overlay on reset (the user is starting the
 *     card over from scratch).
 */
async function handleCardReset(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "card_reset") return;
  const { c, at } = entry.p;

  await db.executeSql(
    `DELETE FROM review_logs
     WHERE flashcard_id = ? AND reviewed_at <= ?`,
    [c, at]
  );

  await db.executeSql(
    `UPDATE flashcards
     SET state = 'new',
         due_date = ?,
         interval = 0,
         repetitions = 0,
         difficulty = 5.0,
         stability = 0,
         lapses = 0,
         last_reviewed = NULL,
         modified = ?
     WHERE id = ? AND modified <= ?`,
    [at, at, c, at]
  );
  await forgetStrandedHistory(db, await resetBy(db, [c], at), at);

  await db.executeSql(
    `INSERT INTO card_state_overlays (flashcard_id, suspended_at, buried_until, modified)
     VALUES (?, NULL, NULL, ?)
     ON CONFLICT(flashcard_id) DO UPDATE SET
       suspended_at = NULL,
       buried_until = NULL,
       modified = excluded.modified
     WHERE excluded.modified > card_state_overlays.modified`,
    [c, at]
  );
  await mirrorOverlayToFlashcard(db, c);
}

/** A session row, newer `modified` wins. `created` stays as first stored. */
async function handleAiSessionUpsert(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "ai_session_upsert") return;
  await db.executeSql(
    `INSERT INTO ai_sessions (
       id, source_kind, source_ref, source_hash, selected_ids,
       deck_id, profile_id, model, spend_cents, turns,
       archived, touched_at, created, modified, notebook
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       source_kind = excluded.source_kind,
       source_ref = excluded.source_ref,
       source_hash = excluded.source_hash,
       selected_ids = excluded.selected_ids,
       deck_id = excluded.deck_id,
       profile_id = excluded.profile_id,
       model = excluded.model,
       spend_cents = excluded.spend_cents,
       turns = excluded.turns,
       archived = excluded.archived,
       touched_at = excluded.touched_at,
       modified = excluded.modified,
       notebook = COALESCE(excluded.notebook, ai_sessions.notebook)
     WHERE excluded.modified > ai_sessions.modified`,
    aiSessionValues(entry.p)
  );
}

/** Staged cards, newer `modified` wins, except that a saved row is never walked back. */
async function handleAiStagedCardsUpsert(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "ai_staged_cards_upsert") return;
  for (const row of entry.p.rows) {
    await db.executeSql(
      `INSERT INTO ai_staged_cards (
         id, session_id, front, back, notes, card_type,
         options, correct, explanation, valid,
         source_page, section_idx, concept_id, status,
         rubric_verdict, rubric_codes, fix_proposal,
         parent_id, origin, dedup_hash, created, modified, source_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         session_id = excluded.session_id,
         front = excluded.front,
         back = excluded.back,
         notes = excluded.notes,
         card_type = excluded.card_type,
         options = excluded.options,
         correct = excluded.correct,
         explanation = excluded.explanation,
         valid = excluded.valid,
         source_page = excluded.source_page,
         section_idx = excluded.section_idx,
         concept_id = excluded.concept_id,
         status = excluded.status,
         rubric_verdict = excluded.rubric_verdict,
         rubric_codes = excluded.rubric_codes,
         fix_proposal = excluded.fix_proposal,
         parent_id = excluded.parent_id,
         origin = excluded.origin,
         dedup_hash = excluded.dedup_hash,
         modified = excluded.modified,
         source_key = COALESCE(excluded.source_key, ai_staged_cards.source_key)
       WHERE excluded.modified > ai_staged_cards.modified
         AND NOT (ai_staged_cards.status = 'saved' AND excluded.status <> 'saved')`,
      aiStagedCardValues(row)
    );
  }
}

/** Replace a page's concepts unless this device already holds a later pass over it. */
async function handleAiConceptsSave(
  db: IDatabaseService,
  _sourceDeviceId: string,
  entry: SyncLogEntry,
  _logger: Logger
): Promise<void> {
  if (entry.o !== "ai_concepts_save") return;
  const { sourceHash, pages, concepts, at } = entry.p;
  for (const page of new Set(pages)) {
    const held = await db.querySql<{ created: string }>(
      "SELECT created FROM ai_source_extractions WHERE source_hash = ? AND page = ?",
      [sourceHash, page],
      { asObject: true }
    );
    if (held.length > 0 && held[0].created >= at) continue;
    await db.executeSql(
      "DELETE FROM ai_source_concepts WHERE source_hash = ? AND page = ?",
      [sourceHash, page]
    );
    for (const c of concepts) {
      if (c.page !== page) continue;
      await db.executeSql(
        `INSERT OR REPLACE INTO ai_source_concepts
           (id, source_hash, page, term, blurb, created, modified)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [aiConceptId(sourceHash, page, c.term), sourceHash, page, c.term, c.blurb, at, at]
      );
    }
    await db.executeSql(
      "INSERT OR REPLACE INTO ai_source_extractions (source_hash, page, created) VALUES (?, ?, ?)",
      [sourceHash, page, at]
    );
  }
}
