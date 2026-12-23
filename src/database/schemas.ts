import type { Database } from "sql.js";
import {
  EXAMS_PROFILE_ID,
  EXAMS_PROFILE_NAME,
  PRESET_HEADING_LEVELS,
  REVIEW_PROFILE_ID,
  REVIEW_PROFILE_NAME,
  headingProfileId,
  headingProfileName,
} from "./types";
import { HIDDEN_LIVE_SET, SUPPORTED_WEIGHTS_VERSIONS } from "../algorithm/fsrs-weights";

import { CURRENT_SCHEMA_VERSION } from "./schema-version";

export { CURRENT_SCHEMA_VERSION };

// Preinstalled, selectable profiles: one per header level (H1–H6) plus a
// title-mode profile (headerLevel 0, cloze off) for whole-note reviews.
// Idempotent (INSERT OR IGNORE) so it is safe in both fresh-DB creation and
// migrations. No tag mappings are seeded — those depend on the user's
// configured base tag and are applied at migration time.
const presetProfileRow = (
  id: string,
  name: string,
  headerLevel: number,
  clozeEnabled: number,
  opts?: { examEnabled?: number; hasNewCardsLimitEnabled?: number; newCardsPerDay?: number }
): string => `
  INSERT OR IGNORE INTO deckprofiles (
    id, name,
    has_new_cards_limit_enabled, new_cards_per_day,
    has_review_cards_limit_enabled, review_cards_per_day,
    header_level, review_order,
    learning_steps, relearning_steps,
    fsrs_request_retention, fsrs_profile,
    cloze_enabled, cloze_show_context,
    exam_enabled,
    is_default, created, modified
  ) VALUES (
    '${id}', '${name}',
    ${opts?.hasNewCardsLimitEnabled ?? 0}, ${opts?.newCardsPerDay ?? 20}, 0, 100,
    ${headerLevel}, 'due-date',
    '1m', '10m',
    0.9, 'STANDARD',
    ${clozeEnabled}, 'hidden',
    ${opts?.examEnabled ?? 0},
    0, datetime('now'), datetime('now')
  );`;

export const SEED_PRESET_PROFILES_SQL = [
  ...PRESET_HEADING_LEVELS.map((level) =>
    presetProfileRow(headingProfileId(level), headingProfileName(level), level, 1)
  ),
  presetProfileRow(REVIEW_PROFILE_ID, REVIEW_PROFILE_NAME, 0, 0),
  presetProfileRow(EXAMS_PROFILE_ID, EXAMS_PROFILE_NAME, 2, 1, {
    examEnabled: 1,
    hasNewCardsLimitEnabled: 1,
    newCardsPerDay: 0,
  }),
].join("\n");

/** Archived decks, kept apart from `decks` because a merge replaces those rows whole. */
export const DECK_ARCHIVES_SQL = `
  CREATE TABLE IF NOT EXISTS deck_archives (
    deck_id TEXT PRIMARY KEY,
    archived_at TEXT,
    modified TEXT NOT NULL
  );
`;

/** Study goals by statistics scope; a removed goal keeps its row with no date, so the newer change wins. */
export const STUDY_GOALS_SQL = `
  CREATE TABLE IF NOT EXISTS study_goals (
    scope TEXT PRIMARY KEY,
    target_date TEXT,
    study_days TEXT NOT NULL DEFAULT '',
    minutes INTEGER,
    cards INTEGER,
    modified TEXT NOT NULL,
    level TEXT,
    fill TEXT
  );
`;

/** Tags put on cards in the app, kept apart from `flashcards.tags`, which a sync rewrites from the note. */
export const CARD_TAGS_SQL = `
  CREATE TABLE IF NOT EXISTS card_tags (
    flashcard_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    present INTEGER NOT NULL,
    modified TEXT NOT NULL,
    PRIMARY KEY (flashcard_id, tag)
  );
`;

// Content of decks installed from .dpkg packages. Preserved across migrations; the working
// decks/flashcards rows are rebuilt from it. No enum CHECKs, so newer rows still load.
export const DIRECTORY_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS directory_decks (
    id TEXT PRIMARY KEY,
    publisher TEXT NOT NULL DEFAULT '',
    slug TEXT NOT NULL,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    manifest TEXT NOT NULL,
    archive_sha256 TEXT NOT NULL,
    file_tags TEXT,
    imported_at TEXT NOT NULL,
    modified TEXT NOT NULL,
    removed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS directory_cards (
    id TEXT PRIMARY KEY,
    directory_deck_id TEXT NOT NULL,
    deck_key TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL,
    type TEXT NOT NULL,
    front TEXT NOT NULL,
    back TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    breadcrumb TEXT NOT NULL DEFAULT '',
    cloze_text TEXT,
    cloze_order INTEGER,
    hint TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    template_row TEXT,
    content_hash TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_directory_cards_deck ON directory_cards(directory_deck_id, position);

  -- A learner's own study settings on a package's profile, only those that differ from the package.
  CREATE TABLE IF NOT EXISTS directory_profile_settings (
    profile_id TEXT PRIMARY KEY,
    settings TEXT NOT NULL DEFAULT '{}',
    modified TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS directory_templates (
    id TEXT PRIMARY KEY,
    directory_deck_id TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    front_template TEXT NOT NULL DEFAULT '',
    front_type TEXT NOT NULL DEFAULT 'md',
    back_template TEXT NOT NULL DEFAULT '',
    back_type TEXT NOT NULL DEFAULT 'md',
    notes_template TEXT,
    notes_type TEXT,
    created TEXT NOT NULL,
    modified TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_directory_templates_deck ON directory_templates(directory_deck_id);
`;

// SQL Table Creation Schema - Used when database file doesn't exist
export const CREATE_TABLES_SQL = `
  PRAGMA foreign_keys = OFF;
  BEGIN;

  -- Deck profiles table
  CREATE TABLE IF NOT EXISTS deckprofiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    has_new_cards_limit_enabled INTEGER NOT NULL DEFAULT 0,
    new_cards_per_day INTEGER NOT NULL DEFAULT 20,
    has_review_cards_limit_enabled INTEGER NOT NULL DEFAULT 0,
    review_cards_per_day INTEGER NOT NULL DEFAULT 100,
    header_level INTEGER NOT NULL DEFAULT 2,
    extra_header_levels TEXT NOT NULL DEFAULT '[]',
    review_order TEXT NOT NULL DEFAULT 'due-date' CHECK (review_order IN ('due-date', 'random')),
    learning_steps TEXT NOT NULL DEFAULT '1m',
    relearning_steps TEXT NOT NULL DEFAULT '10m',
    fsrs_request_retention REAL NOT NULL DEFAULT 0.9,
    fsrs_profile TEXT NOT NULL DEFAULT 'STANDARD' CHECK (fsrs_profile IN ('INTENSIVE', 'STANDARD', 'TRAINED')),
    cloze_enabled INTEGER NOT NULL DEFAULT 1,
    cloze_show_context TEXT NOT NULL DEFAULT 'hidden' CHECK (cloze_show_context IN ('open', 'hidden')),
    exam_enabled INTEGER NOT NULL DEFAULT 0,
    exam_settings TEXT NOT NULL DEFAULT '{}',
    tts_voice TEXT,
    tts_rate REAL,
    tts_lang TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    deleted_at TEXT,
    new_card_order TEXT NOT NULL DEFAULT 'created',
    cloze_group_by_line INTEGER NOT NULL DEFAULT 0,
    inline_cards INTEGER NOT NULL DEFAULT 0,
    group_daily_limits INTEGER NOT NULL DEFAULT 0,
    bury_related_cards INTEGER NOT NULL DEFAULT 0
  );

  -- Profile tag mappings table
  CREATE TABLE IF NOT EXISTS profile_tag_mappings (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    created TEXT NOT NULL,
    deleted_at TEXT,
    UNIQUE(tag)
  );

  -- Decks table
  CREATE TABLE IF NOT EXISTS decks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    filepath TEXT NOT NULL UNIQUE,
    tag TEXT NOT NULL,
    last_reviewed TEXT,
    profile_id TEXT NOT NULL,
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    -- LOCAL-ONLY: mtime of the source markdown file when this deck was last
    -- parsed. Per-device (each device sees its own wall-clock mtime when
    -- iCloud delivers a file). Excluded from mergeRemoteIntoMain.
    last_synced_mtime INTEGER NOT NULL DEFAULT 0,
    -- JSON array of the deck file's frontmatter tags, used for file-level
    -- (Tier 2) template binding. Nullable; absent means no tags.
    file_tags TEXT
  );

  -- Card template cache. Templates are authored as markdown files in the
  -- configured template folder and synced here for tag-driven render-time
  -- binding. Rebuilt from the folder, so it is dropped & recreated on migrate.
  CREATE TABLE IF NOT EXISTS deck_templates (
    id TEXT PRIMARY KEY,
    source_file TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    front_template TEXT NOT NULL DEFAULT '',
    front_type TEXT NOT NULL DEFAULT 'md',
    back_template TEXT NOT NULL DEFAULT '',
    back_type TEXT NOT NULL DEFAULT 'md',
    notes_template TEXT,
    notes_type TEXT,
    created TEXT NOT NULL,
    modified TEXT NOT NULL
  );

  -- Flashcards table
  CREATE TABLE IF NOT EXISTS flashcards (
    id TEXT PRIMARY KEY,
    deck_id TEXT NOT NULL,
    front TEXT NOT NULL,
    back TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('header-paragraph', 'table', 'cloze', 'image-occlusion', 'image-occlusion-v2', 'spatial', 'multiple-choice')),
    source_file TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    breadcrumb TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    cloze_text TEXT,
    cloze_order INTEGER,
    source_node_id TEXT,
    edge_id TEXT,
    hint TEXT NOT NULL DEFAULT '',

    state TEXT NOT NULL CHECK (state IN ('new', 'review')),
    due_date TEXT NOT NULL,
    interval REAL NOT NULL,
    repetitions INTEGER NOT NULL DEFAULT 0,
    difficulty REAL NOT NULL DEFAULT 5.0,
    stability REAL NOT NULL DEFAULT 0,
    lapses INTEGER NOT NULL DEFAULT 0,
    last_reviewed TEXT,
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '',
    suspended_at TEXT,
    buried_until TEXT,
    -- JSON { headers, cells, rowTags } captured for table rows, enabling
    -- render-time template merge ({{ColumnName}}/{{1..N}}) + tag binding.
    template_row TEXT,
    -- Anchor binding key currently present in the source file (locator; the
    -- durable record lives in anchor_bindings).
    anchor TEXT,
    -- Where the card sits in its note (or package), set on every sync.
    note_position INTEGER,
    FOREIGN KEY (deck_id) REFERENCES decks(id) ON DELETE CASCADE
  );

  -- Review sessions table
  CREATE TABLE IF NOT EXISTS review_sessions (
    id TEXT PRIMARY KEY,
    deck_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    goal_total INTEGER NOT NULL,
    done_unique INTEGER NOT NULL DEFAULT 0
  );

  -- Review logs table
  CREATE TABLE IF NOT EXISTS review_logs (
    id TEXT PRIMARY KEY,
    flashcard_id TEXT NOT NULL,
    session_id TEXT,
    last_reviewed_at TEXT NOT NULL,
    shown_at TEXT,
    reviewed_at TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK (rating IN (1, 2, 3, 4)),
    rating_label TEXT NOT NULL CHECK (rating_label IN ('again', 'hard', 'good', 'easy')),
    time_elapsed_ms INTEGER,
    old_state TEXT NOT NULL CHECK (old_state IN ('new', 'review')),
    old_repetitions INTEGER NOT NULL DEFAULT 0,
    old_lapses INTEGER NOT NULL DEFAULT 0,
    old_stability REAL NOT NULL DEFAULT 0,
    old_difficulty REAL NOT NULL DEFAULT 5.0,
    new_state TEXT NOT NULL CHECK (new_state IN ('new', 'review')),
    new_repetitions INTEGER NOT NULL DEFAULT 0,
    new_lapses INTEGER NOT NULL DEFAULT 0,
    new_stability REAL NOT NULL DEFAULT 2.5,
    new_difficulty REAL NOT NULL DEFAULT 5.0,
    old_interval_minutes INTEGER NOT NULL,
    new_interval_minutes INTEGER NOT NULL,
    old_due_at TEXT NOT NULL,
    new_due_at TEXT NOT NULL,
    elapsed_days REAL NOT NULL,
    retrievability REAL NOT NULL,
    request_retention REAL NOT NULL,
    profile TEXT NOT NULL DEFAULT 'STANDARD' CHECK (profile IN ('INTENSIVE', 'STANDARD', 'TRAINED')),
    maximum_interval_days INTEGER NOT NULL,
    min_minutes INTEGER NOT NULL,
    fsrs_weights_version TEXT NOT NULL,
    scheduler_version TEXT NOT NULL,
    note_model_id TEXT,
    card_template_id TEXT,
    content_hash TEXT,
    client TEXT,
    fsrs_weight_set_id TEXT
  );

  -- Trained FSRS weight sets (history of every applied optimization run)
  CREATE TABLE IF NOT EXISTS fsrs_weight_sets (
    id TEXT PRIMARY KEY,
    weights TEXT NOT NULL,
    trained_at TEXT NOT NULL,
    reviews_trained INTEGER NOT NULL DEFAULT 0,
    cards_trained INTEGER NOT NULL DEFAULT 0,
    before_log_loss REAL,
    after_log_loss REAL,
    steps INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    weights_version TEXT NOT NULL DEFAULT 'fsrs-6',
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    deleted_at TEXT
  );

  -- Custom decks table
  CREATE TABLE IF NOT EXISTS custom_decks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    deck_type TEXT NOT NULL DEFAULT 'manual',
    filter_definition TEXT,
    last_reviewed TEXT,
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    deleted_at TEXT
  );

  -- Custom deck cards junction table (many-to-many)
  CREATE TABLE IF NOT EXISTS custom_deck_cards (
    id TEXT PRIMARY KEY,
    custom_deck_id TEXT NOT NULL,
    flashcard_id TEXT NOT NULL,
    created TEXT NOT NULL,
    UNIQUE(custom_deck_id, flashcard_id),
    FOREIGN KEY (custom_deck_id) REFERENCES custom_decks(id) ON DELETE CASCADE,
    FOREIGN KEY (flashcard_id) REFERENCES flashcards(id) ON DELETE CASCADE
  );

  -- Custom deck card tombstones (local-only; tracks junction-table removals for sync log idempotency)
  CREATE TABLE IF NOT EXISTS custom_deck_card_tombstones (
    custom_deck_id TEXT NOT NULL,
    flashcard_id TEXT NOT NULL,
    removed_at_hlc TEXT NOT NULL,
    PRIMARY KEY (custom_deck_id, flashcard_id)
  );

  -- Sync log idempotency table (local-only; per-device high-water marks for applied ops)
  CREATE TABLE IF NOT EXISTS journal_state (
    source_device_id TEXT PRIMARY KEY,
    last_applied_seq INTEGER NOT NULL,
    last_applied_hlc TEXT NOT NULL,
    last_applied_at TEXT NOT NULL,
    byte_offset INTEGER NOT NULL DEFAULT 0
  );

  -- Durable anchor-key -> card-id bindings. Preserved across migrations and
  -- merged append-only, so a rebuilt or fresh database can re-attach cards
  -- parsed from anchored files to their original ids and review history.
  CREATE TABLE IF NOT EXISTS anchor_bindings (
    anchor TEXT PRIMARY KEY,
    flashcard_id TEXT NOT NULL,
    created TEXT NOT NULL
  );

  -- Durable per-card suspend/bury state. Preserved across migrations and
  -- merged last-writer-wins on its own modified timestamp; the matching
  -- flashcards columns are a query-time cache mirrored from these rows.
  CREATE TABLE IF NOT EXISTS card_state_overlays (
    flashcard_id TEXT PRIMARY KEY,
    suspended_at TEXT,
    buried_until TEXT,
    modified TEXT NOT NULL
  );

  -- Cram (drill) sessions: isolated from real scheduling — no review_logs,
  -- no flashcard mutations. deck_key is FileDeck.id / DeckGroup.tag / CustomDeck.id.
  CREATE TABLE IF NOT EXISTS cram_sessions (
    id TEXT PRIMARY KEY,
    deck_key TEXT NOT NULL,
    deck_kind TEXT NOT NULL CHECK (deck_kind IN ('file', 'group', 'custom')),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    goal_total INTEGER NOT NULL DEFAULT 0,
    graduated_count INTEGER NOT NULL DEFAULT 0,
    created TEXT NOT NULL,
    modified TEXT NOT NULL
  );

  -- Per-card ephemeral cram state (temporary FSRS-like state, disposable).
  CREATE TABLE IF NOT EXISTS cram_cards (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    flashcard_id TEXT NOT NULL,
    temp_state TEXT NOT NULL DEFAULT 'new' CHECK (temp_state IN ('new', 'review')),
    temp_stability REAL NOT NULL DEFAULT 0,
    temp_difficulty REAL NOT NULL DEFAULT 5.0,
    temp_interval REAL NOT NULL DEFAULT 0,
    temp_due_at TEXT NOT NULL,
    reps INTEGER NOT NULL DEFAULT 0,
    graduated_at TEXT,
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES cram_sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (flashcard_id) REFERENCES flashcards(id) ON DELETE CASCADE
  );

  -- Exam attempts: append-only, immutable once ended; only ended attempts are
  -- persisted (the session row is the commit marker for its answers). Merged
  -- as a union by id. deck_key is FileDeck.id / DeckGroup.tag / CustomDeck.id.
  -- No enum CHECKs: these tables persist across versions, so a CHECK would
  -- force a rebuild the day a new value lands; the writer enforces values.
  CREATE TABLE IF NOT EXISTS exam_sessions (
    id TEXT PRIMARY KEY,
    deck_key TEXT NOT NULL,
    deck_kind TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    config_json TEXT NOT NULL,
    question_count INTEGER NOT NULL,
    correct_count INTEGER NOT NULL,
    score_pct REAL NOT NULL,
    passed INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    created TEXT NOT NULL
  );

  -- Per-question answer snapshots (display texts; grading is by option index
  -- in memory). id is deterministic: sessionId || ':' || ordinal. No FKs at
  -- all: flashcard_id outlives card deletion (review_logs semantics), and
  -- session_id can't reference exam_sessions because answers are written
  -- BEFORE their session row — the session row is the commit marker.
  CREATE TABLE IF NOT EXISTS exam_answers (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    flashcard_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    question_type TEXT NOT NULL,
    grading_method TEXT NOT NULL,
    prompt TEXT NOT NULL,
    correct_answer TEXT NOT NULL,
    given_answer TEXT NOT NULL,
    is_correct INTEGER NOT NULL,
    time_ms INTEGER,
    created TEXT NOT NULL
  );


  -- AI workbench. A session is a source plus a selection plus everything that
  -- came out of it; a staged card is a proposal with a verdict and a lineage.
  -- Both are mutable and merge newer-wins by modified, like the cram tables,
  -- so a pile started on one device can be triaged on another.
  --
  -- No enum CHECKs: these persist across versions, so a CHECK would force a
  -- rebuild the day a new card type or origin lands; the writer enforces values.
  CREATE TABLE IF NOT EXISTS ai_sessions (
    id TEXT PRIMARY KEY,
    -- pdf | note | selection
    source_kind TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    -- The hash already computed for the OCR cache, so a resumed session finds
    -- its transcribed pages instead of paying for them twice.
    source_hash TEXT,
    -- JSON array of chapter ids, so Resume restores the tree as it was left.
    selected_ids TEXT NOT NULL DEFAULT '[]',
    deck_id TEXT,
    profile_id TEXT,
    model TEXT,
    spend_cents REAL NOT NULL DEFAULT 0,
    -- Append-only JSON log of prompts and answers: refinement adds a turn, it
    -- never rewrites one.
    turns TEXT NOT NULL DEFAULT '[]',
    archived INTEGER NOT NULL DEFAULT 0,
    touched_at TEXT NOT NULL,
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    -- JSON notebook: its name and sources; NULL on sessions from before notebooks.
    -- Last, so rows read by position keep the columns before it where they were.
    notebook TEXT
  );

  -- Proposals, not cards. These never reach the vault until they are saved, so
  -- nothing here has a foreign key into flashcards: a staged card may never
  -- become one, and one that does outlives its session.
  CREATE TABLE IF NOT EXISTS ai_staged_cards (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    front TEXT NOT NULL,
    back TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    -- basic | cloze | reversed | occlusion | mcq
    card_type TEXT NOT NULL DEFAULT 'basic',
    -- MCQ only. options is a JSON array of strings; correct a JSON array of
    -- indices — one is single-answer, several is multi-select graded
    -- all-or-nothing.
    options TEXT,
    correct TEXT,
    explanation TEXT,
    -- Cached result of the local parse check, so a question is never saved only
    -- to be skipped later by the exam setup dialog.
    valid INTEGER,
    source_page INTEGER,
    section_idx INTEGER,
    concept_id TEXT,
    -- proposed | kept | saved | discarded | superseded. saved is terminal: the card is in
    -- the vault now, and a merge must never walk it back.
    status TEXT NOT NULL DEFAULT 'proposed',
    -- pass | flagged, plus a JSON array of rubric codes. NULL verdict means the
    -- critique has not run or could not — which is not the same as passing.
    rubric_verdict TEXT,
    rubric_codes TEXT,
    fix_proposal TEXT,
    -- Lineage. A split writes children and leaves the parent discarded; a
    -- rewrite keeps the original behind its replacement. Nothing is deleted, so
    -- what the AI replaced stays readable and a fix can be undone.
    parent_id TEXT,
    -- generate | chat_capture | split | rewrite | add_context
    origin TEXT NOT NULL DEFAULT 'generate',
    -- The front-text id this card would be saved under, checked against the
    -- destination deck before it is staged.
    dedup_hash TEXT,
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    -- The notebook source the card came from (a PDF hash, note:<path>, photos:<id>).
    source_key TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ai_staged_session ON ai_staged_cards(session_id, status);
  CREATE INDEX IF NOT EXISTS idx_ai_staged_dedup ON ai_staged_cards(dedup_hash);
  CREATE INDEX IF NOT EXISTS idx_ai_sessions_touched ON ai_sessions(archived, touched_at);


  -- Examinable concepts extracted from a source, cached by its hash so one pass
  -- serves every session over that PDF.
  CREATE TABLE IF NOT EXISTS ai_source_concepts (
    id TEXT PRIMARY KEY,
    source_hash TEXT NOT NULL,
    page INTEGER NOT NULL,
    term TEXT NOT NULL,
    blurb TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL,
    modified TEXT NOT NULL
  );

  -- Which pages have been through extraction. Without this a page with no
  -- concepts is indistinguishable from one nobody has read, and a solutions page
  -- would be reported as a gap forever.
  CREATE TABLE IF NOT EXISTS ai_source_extractions (
    source_hash TEXT NOT NULL,
    page INTEGER NOT NULL,
    created TEXT NOT NULL,
    PRIMARY KEY (source_hash, page)
  );
  CREATE INDEX IF NOT EXISTS idx_ai_concepts_source ON ai_source_concepts(source_hash, page);

  -- Insert DEFAULT profile
  INSERT OR IGNORE INTO deckprofiles (
    id, name,
    has_new_cards_limit_enabled, new_cards_per_day,
    has_review_cards_limit_enabled, review_cards_per_day,
    header_level, review_order,
    learning_steps, relearning_steps,
    fsrs_request_retention, fsrs_profile,
    is_default, created, modified
  ) VALUES (
    'profile_default',
    'DEFAULT',
    0, 20,
    0, 100,
    2, 'due-date',
    '1m', '10m',
    0.9, 'STANDARD',
    1,
    datetime('now'),
    datetime('now')
  );

  -- Insert preinstalled per-header-level + review profiles
  ${SEED_PRESET_PROFILES_SQL}

  -- Create indexes
  CREATE INDEX IF NOT EXISTS idx_deckprofiles_name ON deckprofiles(name);
  CREATE INDEX IF NOT EXISTS idx_deckprofiles_is_default ON deckprofiles(is_default);
  CREATE INDEX IF NOT EXISTS idx_profile_tag_mappings_profile ON profile_tag_mappings(profile_id);
  CREATE INDEX IF NOT EXISTS idx_profile_tag_mappings_tag ON profile_tag_mappings(tag);
  CREATE INDEX IF NOT EXISTS idx_decks_profile_id ON decks(profile_id);
  CREATE INDEX IF NOT EXISTS idx_decks_tag ON decks(tag);
  CREATE INDEX IF NOT EXISTS idx_deck_templates_source ON deck_templates(source_file);
  CREATE INDEX IF NOT EXISTS idx_flashcards_deck_id ON flashcards(deck_id);
  CREATE INDEX IF NOT EXISTS idx_flashcards_due_date ON flashcards(due_date);
  CREATE INDEX IF NOT EXISTS idx_flashcards_suspended ON flashcards(suspended_at);
  CREATE INDEX IF NOT EXISTS idx_flashcards_buried ON flashcards(buried_until);
  CREATE INDEX IF NOT EXISTS idx_review_sessions_deck_id ON review_sessions(deck_id);
  CREATE INDEX IF NOT EXISTS idx_review_logs_flashcard_id ON review_logs(flashcard_id);
  CREATE INDEX IF NOT EXISTS idx_review_logs_session_id ON review_logs(session_id);
  CREATE INDEX IF NOT EXISTS idx_review_logs_reviewed_at ON review_logs(reviewed_at);

  -- Forecast-optimized indexes
  CREATE INDEX IF NOT EXISTS idx_flashcards_deck_due ON flashcards(deck_id, due_date);
  CREATE INDEX IF NOT EXISTS idx_review_logs_join ON review_logs(flashcard_id, reviewed_at);
  -- Cloze sibling/group lookups filter by (deck_id, front).
  CREATE INDEX IF NOT EXISTS idx_flashcards_deck_front ON flashcards(deck_id, front);

  -- Anchor indexes
  CREATE INDEX IF NOT EXISTS idx_flashcards_anchor ON flashcards(anchor);
  CREATE INDEX IF NOT EXISTS idx_anchor_bindings_flashcard ON anchor_bindings(flashcard_id);

  -- Custom deck indexes
  CREATE INDEX IF NOT EXISTS idx_custom_deck_cards_deck ON custom_deck_cards(custom_deck_id);
  CREATE INDEX IF NOT EXISTS idx_custom_deck_cards_card ON custom_deck_cards(flashcard_id);

  -- Cram indexes (queue lookup = earliest non-graduated by due time)
  CREATE INDEX IF NOT EXISTS idx_cram_cards_queue ON cram_cards(session_id, graduated_at, temp_due_at);
  CREATE INDEX IF NOT EXISTS idx_cram_cards_flashcard ON cram_cards(flashcard_id);
  CREATE INDEX IF NOT EXISTS idx_cram_sessions_deck ON cram_sessions(deck_key);

  -- Exam indexes (attempt history by selection; answers by session)
  CREATE INDEX IF NOT EXISTS idx_exam_sessions_deck ON exam_sessions(deck_key);
  CREATE INDEX IF NOT EXISTS idx_exam_answers_session ON exam_answers(session_id);

  -- Tombstone indexes (so live-row scans stay cheap)
  CREATE INDEX IF NOT EXISTS idx_deckprofiles_live ON deckprofiles(deleted_at);
  CREATE INDEX IF NOT EXISTS idx_profile_tag_mappings_live ON profile_tag_mappings(deleted_at);
  CREATE INDEX IF NOT EXISTS idx_custom_decks_live ON custom_decks(deleted_at);

  -- Trained weight set indexes (active = newest live by trained_at)
  CREATE INDEX IF NOT EXISTS idx_fsrs_weight_sets_live ON fsrs_weight_sets(deleted_at);
  CREATE INDEX IF NOT EXISTS idx_fsrs_weight_sets_trained_at ON fsrs_weight_sets(trained_at);

  ${DECK_ARCHIVES_SQL}
  ${STUDY_GOALS_SQL}

  ${CARD_TAGS_SQL}

  ${DIRECTORY_TABLES_SQL}

  -- Set schema version
  PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};

  COMMIT;
  PRAGMA foreign_keys = ON;
`;

function getColumnNames(db: Database, tableName: string): string[] {
  try {
    const stmt = db.prepare(`PRAGMA table_info(${tableName})`);
    const columns: string[] = [];
    while (stmt.step()) {
      const row = stmt.get();
      columns.push(row[1] as string); // column name is at index 1
    }
    stmt.free();
    return columns;
  } catch {
    return [];
  }
}


export function buildMigrationSQL(db: Database): string {
  const reviewLogsColumns = getColumnNames(db, "review_logs");
  const reviewLogsExists = reviewLogsColumns.length > 0;
  const deckprofilesColumns = getColumnNames(db, "deckprofiles");
  const needsLearningSteps = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("learning_steps");
  const needsCloze = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("cloze_enabled");
  const needsUseTrained = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("fsrs_use_trained");
  const needsDeckprofilesDeletedAt = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("deleted_at");
  const needsExtraHeaderLevels = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("extra_header_levels");
  const needsExamColumns = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("exam_enabled");
  const needsTts = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("tts_voice");
  const needsNewCardOrder = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("new_card_order");
  const needsClozeGroupByLine = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("cloze_group_by_line");
  const needsInlineCards = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("inline_cards");
  const needsGroupDailyLimits = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("group_daily_limits");
  const needsBuryRelatedCards = deckprofilesColumns.length > 0 && !deckprofilesColumns.includes("bury_related_cards");
  const customDecksColumns = getColumnNames(db, "custom_decks");
  const needsDeckType = customDecksColumns.length > 0 && !customDecksColumns.includes("deck_type");
  const needsCustomDecksDeletedAt = customDecksColumns.length > 0 && !customDecksColumns.includes("deleted_at");
  const tagMappingColumns = getColumnNames(db, "profile_tag_mappings");
  const tagMappingHasDeletedAt = tagMappingColumns.includes("deleted_at");
  const flashcardsColumns = getColumnNames(db, "flashcards");
  const canSeedOverlays =
    flashcardsColumns.includes("suspended_at") &&
    flashcardsColumns.includes("buried_until");

  // Helper: pick current column, fall back to old renamed column, then default
  const col = (
    columns: string[],
    currentName: string,
    oldName: string | null,
    fallback: string
  ): string => {
    if (columns.includes(currentName)) return currentName;
    if (oldName && columns.includes(oldName)) return `${oldName} as ${currentName}`;
    return `${fallback} as ${currentName}`;
  };

  // Resolve the source column name (current, renamed, or null when absent).
  const pick = (
    columns: string[],
    currentName: string,
    oldName: string | null
  ): string | null => {
    if (columns.includes(currentName)) return currentName;
    if (oldName && columns.includes(oldName)) return oldName;
    return null;
  };

  // NOT NULL-safe passthrough: COALESCE the existing column with its default so a
  // legacy NULL is coerced rather than silently dropped by the rebuilt table's
  // NOT NULL constraint. Falls back to the default literal when the column is absent.
  const reqCol = (
    columns: string[],
    currentName: string,
    oldName: string | null,
    fallback: string
  ): string => {
    const s = pick(columns, currentName, oldName);
    return `${s ? `COALESCE(${s}, ${fallback})` : fallback} as ${currentName}`;
  };

  // CHECK-constrained passthrough: map the existing value through a CASE so legacy
  // values that the rebuilt table's CHECK would reject (capitalized rating labels,
  // the removed INTENSIVE profile, NULLs) are coerced to a valid value instead of
  // dropping the whole row.
  const enumCol = (
    columns: string[],
    currentName: string,
    expr: (sqlCol: string) => string,
    fallback: string
  ): string => {
    const s = pick(columns, currentName, null);
    return `${s ? expr(s) : fallback} as ${currentName}`;
  };

  // Build review_logs migration (with fallbacks for renamed columns)
  const rl = reviewLogsColumns;
  const reviewLogsSelect = [
    "id",
    "flashcard_id",
    col(rl, "session_id", null, "NULL"),
    reqCol(rl, "last_reviewed_at", null, "datetime('now')"),
    col(rl, "shown_at", null, "NULL"),
    reqCol(rl, "reviewed_at", null, "datetime('now')"),
    enumCol(rl, "rating", (c) => `CASE WHEN ${c} IN (1, 2, 3, 4) THEN ${c} ELSE 3 END`, "3"),
    enumCol(
      rl,
      "rating_label",
      (c) => `CASE WHEN LOWER(${c}) IN ('again', 'hard', 'good', 'easy') THEN LOWER(${c}) ELSE 'good' END`,
      "'good'"
    ),
    col(rl, "time_elapsed_ms", "time_elapsed", "NULL"),
    enumCol(rl, "old_state", (c) => `CASE WHEN ${c} IN ('new', 'review') THEN ${c} ELSE 'new' END`, "'new'"),
    reqCol(rl, "old_repetitions", null, "0"),
    reqCol(rl, "old_lapses", null, "0"),
    reqCol(rl, "old_stability", null, "0"),
    reqCol(rl, "old_difficulty", null, "5.0"),
    enumCol(rl, "new_state", (c) => `CASE WHEN ${c} IN ('new', 'review') THEN ${c} ELSE 'review' END`, "'review'"),
    reqCol(rl, "new_repetitions", null, "1"),
    reqCol(rl, "new_lapses", null, "0"),
    reqCol(rl, "new_stability", null, "2.5"),
    reqCol(rl, "new_difficulty", null, "5.0"),
    reqCol(rl, "old_interval_minutes", "old_interval", "0"),
    reqCol(rl, "new_interval_minutes", "new_interval", "1440"),
    reqCol(rl, "old_due_at", "old_due_date", "datetime('now')"),
    reqCol(rl, "new_due_at", "new_due_date", "datetime('now', '+1 day')"),
    reqCol(rl, "elapsed_days", null, "1.0"),
    reqCol(rl, "retrievability", null, "0.9"),
    reqCol(rl, "request_retention", null, "0.9"),
    // Legacy INTENSIVE is collapsed to STANDARD; anything unknown defaults to STANDARD.
    enumCol(
      rl,
      "profile",
      (c) => `CASE WHEN ${c} = 'INTENSIVE' THEN 'STANDARD' WHEN ${c} IN ('STANDARD', 'TRAINED') THEN ${c} ELSE 'STANDARD' END`,
      "'STANDARD'"
    ),
    reqCol(rl, "maximum_interval_days", null, "36500"),
    reqCol(rl, "min_minutes", null, "1"),
    reqCol(rl, "fsrs_weights_version", "weights_version", "'1.0'"),
    reqCol(rl, "scheduler_version", null, "'1.0'"),
    col(rl, "note_model_id", null, "NULL"),
    col(rl, "card_template_id", null, "NULL"),
    col(rl, "content_hash", null, "NULL"),
    col(rl, "client", null, "NULL"),
    col(rl, "fsrs_weight_set_id", null, "NULL"),
  ].join(", ");

  return `
    PRAGMA foreign_keys = OFF;
    BEGIN;

    -- Preserve deckprofiles (schema unchanged, CREATE IF NOT EXISTS keeps existing)
    CREATE TABLE IF NOT EXISTS deckprofiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      has_new_cards_limit_enabled INTEGER NOT NULL DEFAULT 0,
      new_cards_per_day INTEGER NOT NULL DEFAULT 20,
      has_review_cards_limit_enabled INTEGER NOT NULL DEFAULT 0,
      review_cards_per_day INTEGER NOT NULL DEFAULT 100,
      header_level INTEGER NOT NULL DEFAULT 2,
      extra_header_levels TEXT NOT NULL DEFAULT '[]',
      review_order TEXT NOT NULL DEFAULT 'due-date' CHECK (review_order IN ('due-date', 'random')),
      learning_steps TEXT NOT NULL DEFAULT '1m',
      relearning_steps TEXT NOT NULL DEFAULT '10m',
      fsrs_request_retention REAL NOT NULL DEFAULT 0.9,
      fsrs_profile TEXT NOT NULL DEFAULT 'STANDARD' CHECK (fsrs_profile IN ('INTENSIVE', 'STANDARD')),
      fsrs_use_trained INTEGER NOT NULL DEFAULT 0,
      cloze_enabled INTEGER NOT NULL DEFAULT 0,
      cloze_show_context TEXT NOT NULL DEFAULT 'open' CHECK (cloze_show_context IN ('open', 'hidden')),
      exam_enabled INTEGER NOT NULL DEFAULT 0,
      exam_settings TEXT NOT NULL DEFAULT '{}',
      tts_voice TEXT,
      tts_rate REAL,
      tts_lang TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      deleted_at TEXT,
      new_card_order TEXT NOT NULL DEFAULT 'created',
      cloze_group_by_line INTEGER NOT NULL DEFAULT 0,
      inline_cards INTEGER NOT NULL DEFAULT 0,
      group_daily_limits INTEGER NOT NULL DEFAULT 0,
      bury_related_cards INTEGER NOT NULL DEFAULT 0
    );

    ${needsLearningSteps ? `
    ALTER TABLE deckprofiles ADD COLUMN learning_steps TEXT NOT NULL DEFAULT '1m';
    ALTER TABLE deckprofiles ADD COLUMN relearning_steps TEXT NOT NULL DEFAULT '10m';
    UPDATE deckprofiles SET learning_steps = '1m' WHERE fsrs_profile = 'INTENSIVE';
    ` : ""}

    ${needsCloze ? `
    ALTER TABLE deckprofiles ADD COLUMN cloze_enabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE deckprofiles ADD COLUMN cloze_show_context TEXT NOT NULL DEFAULT 'open';
    ` : ""}

    ${needsUseTrained ? `
    ALTER TABLE deckprofiles ADD COLUMN fsrs_use_trained INTEGER NOT NULL DEFAULT 0;
    ` : ""}

    ${needsDeckprofilesDeletedAt ? `
    ALTER TABLE deckprofiles ADD COLUMN deleted_at TEXT;
    ` : ""}

    ${needsExtraHeaderLevels ? `
    ALTER TABLE deckprofiles ADD COLUMN extra_header_levels TEXT NOT NULL DEFAULT '[]';
    ` : ""}

    ${needsExamColumns ? `
    ALTER TABLE deckprofiles ADD COLUMN exam_enabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE deckprofiles ADD COLUMN exam_settings TEXT NOT NULL DEFAULT '{}';
    ` : ""}

    ${needsTts ? `
    ALTER TABLE deckprofiles ADD COLUMN tts_voice TEXT;
    ALTER TABLE deckprofiles ADD COLUMN tts_rate REAL;
    ALTER TABLE deckprofiles ADD COLUMN tts_lang TEXT;
    ` : ""}

    ${needsNewCardOrder ? `
    ALTER TABLE deckprofiles ADD COLUMN new_card_order TEXT NOT NULL DEFAULT 'created';
    ` : ""}

    ${needsClozeGroupByLine ? `
    ALTER TABLE deckprofiles ADD COLUMN cloze_group_by_line INTEGER NOT NULL DEFAULT 0;
    ` : ""}

    ${needsInlineCards ? `
    ALTER TABLE deckprofiles ADD COLUMN inline_cards INTEGER NOT NULL DEFAULT 0;
    ` : ""}

    ${needsGroupDailyLimits ? `
    ALTER TABLE deckprofiles ADD COLUMN group_daily_limits INTEGER NOT NULL DEFAULT 0;
    ` : ""}

    ${needsBuryRelatedCards ? `
    ALTER TABLE deckprofiles ADD COLUMN bury_related_cards INTEGER NOT NULL DEFAULT 0;
    ` : ""}

    INSERT OR IGNORE INTO deckprofiles (
      id, name,
      has_new_cards_limit_enabled, new_cards_per_day,
      has_review_cards_limit_enabled, review_cards_per_day,
      header_level, review_order,
      learning_steps, relearning_steps,
      fsrs_request_retention, fsrs_profile,
      is_default, created, modified
    ) VALUES (
      'profile_default',
      'DEFAULT',
      0, 20,
      0, 100,
      2, 'due-date',
      '1m', '10m',
      0.9, 'STANDARD',
      1,
      datetime('now'),
      datetime('now')
    );

    -- Collapse INTENSIVE into STANDARD and promote the trained flag to a first-class
    -- TRAINED profile. Rebuild is required to change the fsrs_profile CHECK and drop the
    -- fsrs_use_trained column. The ALTER blocks above guarantee every referenced column
    -- exists before this SELECT runs.
    CREATE TABLE deckprofiles_new (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      has_new_cards_limit_enabled INTEGER NOT NULL DEFAULT 0,
      new_cards_per_day INTEGER NOT NULL DEFAULT 20,
      has_review_cards_limit_enabled INTEGER NOT NULL DEFAULT 0,
      review_cards_per_day INTEGER NOT NULL DEFAULT 100,
      header_level INTEGER NOT NULL DEFAULT 2,
      extra_header_levels TEXT NOT NULL DEFAULT '[]',
      review_order TEXT NOT NULL DEFAULT 'due-date' CHECK (review_order IN ('due-date', 'random')),
      learning_steps TEXT NOT NULL DEFAULT '1m',
      relearning_steps TEXT NOT NULL DEFAULT '10m',
      fsrs_request_retention REAL NOT NULL DEFAULT 0.9,
      fsrs_profile TEXT NOT NULL DEFAULT 'STANDARD' CHECK (fsrs_profile IN ('INTENSIVE', 'STANDARD', 'TRAINED')),
      cloze_enabled INTEGER NOT NULL DEFAULT 1,
      cloze_show_context TEXT NOT NULL DEFAULT 'hidden' CHECK (cloze_show_context IN ('open', 'hidden')),
      exam_enabled INTEGER NOT NULL DEFAULT 0,
      exam_settings TEXT NOT NULL DEFAULT '{}',
      tts_voice TEXT,
      tts_rate REAL,
      tts_lang TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      deleted_at TEXT,
      new_card_order TEXT NOT NULL DEFAULT 'created',
      cloze_group_by_line INTEGER NOT NULL DEFAULT 0,
      inline_cards INTEGER NOT NULL DEFAULT 0,
      group_daily_limits INTEGER NOT NULL DEFAULT 0,
      bury_related_cards INTEGER NOT NULL DEFAULT 0
    );

    INSERT OR IGNORE INTO deckprofiles_new (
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
    )
    SELECT
      id, name,
      has_new_cards_limit_enabled, new_cards_per_day,
      has_review_cards_limit_enabled, review_cards_per_day,
      header_level, extra_header_levels, review_order,
      learning_steps, relearning_steps,
      fsrs_request_retention,
      CASE
        WHEN fsrs_use_trained = 1 THEN 'TRAINED'
        WHEN fsrs_profile = 'INTENSIVE' THEN 'STANDARD'
        ELSE fsrs_profile
      END,
      cloze_enabled, cloze_show_context,
      exam_enabled, exam_settings,
      tts_voice, tts_rate, tts_lang,
      is_default, created, modified, deleted_at, new_card_order, cloze_group_by_line, inline_cards, group_daily_limits, bury_related_cards
    FROM deckprofiles;

    DROP TABLE deckprofiles;
    ALTER TABLE deckprofiles_new RENAME TO deckprofiles;

    -- Seed preinstalled per-header-level + review profiles (after the rebuild so
    -- they land in the final table; idempotent for already-migrated databases).
    ${SEED_PRESET_PROFILES_SQL}

    -- Preserve profile_tag_mappings (recreate with UNIQUE(tag) constraint)
    CREATE TABLE IF NOT EXISTS profile_tag_mappings (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      created TEXT NOT NULL
    );

    CREATE TABLE profile_tag_mappings_new (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      created TEXT NOT NULL,
      deleted_at TEXT,
      UNIQUE(tag)
    );

    INSERT OR IGNORE INTO profile_tag_mappings_new (id, profile_id, tag, created, deleted_at)
    SELECT id, profile_id, tag, created, ${tagMappingHasDeletedAt ? "deleted_at" : "NULL"}
    FROM profile_tag_mappings
    ORDER BY created DESC;

    DROP TABLE profile_tag_mappings;
    ALTER TABLE profile_tag_mappings_new RENAME TO profile_tag_mappings;

    -- Preserve review_sessions (schema stable, CREATE IF NOT EXISTS keeps existing)
    CREATE TABLE IF NOT EXISTS review_sessions (
      id TEXT PRIMARY KEY,
      deck_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      goal_total INTEGER NOT NULL,
      done_unique INTEGER NOT NULL DEFAULT 0
    );

    -- Migrate review_logs. reviewLogsSelect normalizes every CHECK-constrained and
    -- NOT NULL column (rating, rating_label, old/new_state, profile, numerics) so legacy
    -- rows are coerced into valid values instead of being silently skipped. OR IGNORE is
    -- kept only as a last-resort guard against an unforeseen bad row aborting the whole
    -- migration; callers compare row counts before/after and warn if anything is dropped.
    CREATE TABLE review_logs_new (
      id TEXT PRIMARY KEY,
      flashcard_id TEXT NOT NULL,
      session_id TEXT,
      last_reviewed_at TEXT NOT NULL,
      shown_at TEXT,
      reviewed_at TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK (rating IN (1, 2, 3, 4)),
      rating_label TEXT NOT NULL CHECK (rating_label IN ('again', 'hard', 'good', 'easy')),
      time_elapsed_ms INTEGER,
      old_state TEXT NOT NULL CHECK (old_state IN ('new', 'review')),
      old_repetitions INTEGER NOT NULL DEFAULT 0,
      old_lapses INTEGER NOT NULL DEFAULT 0,
      old_stability REAL NOT NULL DEFAULT 0,
      old_difficulty REAL NOT NULL DEFAULT 5.0,
      new_state TEXT NOT NULL CHECK (new_state IN ('new', 'review')),
      new_repetitions INTEGER NOT NULL DEFAULT 0,
      new_lapses INTEGER NOT NULL DEFAULT 0,
      new_stability REAL NOT NULL DEFAULT 2.5,
      new_difficulty REAL NOT NULL DEFAULT 5.0,
      old_interval_minutes INTEGER NOT NULL,
      new_interval_minutes INTEGER NOT NULL,
      old_due_at TEXT NOT NULL,
      new_due_at TEXT NOT NULL,
      elapsed_days REAL NOT NULL,
      retrievability REAL NOT NULL,
      request_retention REAL NOT NULL,
      profile TEXT NOT NULL DEFAULT 'STANDARD' CHECK (profile IN ('INTENSIVE', 'STANDARD', 'TRAINED')),
      maximum_interval_days INTEGER NOT NULL,
      min_minutes INTEGER NOT NULL,
      fsrs_weights_version TEXT NOT NULL,
      scheduler_version TEXT NOT NULL,
      note_model_id TEXT,
      card_template_id TEXT,
      content_hash TEXT,
      client TEXT,
      fsrs_weight_set_id TEXT
    );

    ${reviewLogsExists ? `INSERT OR IGNORE INTO review_logs_new (id, flashcard_id, session_id, last_reviewed_at, shown_at, reviewed_at, rating, rating_label, time_elapsed_ms, old_state, old_repetitions, old_lapses, old_stability, old_difficulty, new_state, new_repetitions, new_lapses, new_stability, new_difficulty, old_interval_minutes, new_interval_minutes, old_due_at, new_due_at, elapsed_days, retrievability, request_retention, profile, maximum_interval_days, min_minutes, fsrs_weights_version, scheduler_version, note_model_id, card_template_id, content_hash, client, fsrs_weight_set_id)
    SELECT ${reviewLogsSelect} FROM review_logs;` : ""}

    DROP TABLE IF EXISTS review_logs;
    ALTER TABLE review_logs_new RENAME TO review_logs;

    -- Trained FSRS weight sets (idempotent; created on upgrade)
    CREATE TABLE IF NOT EXISTS fsrs_weight_sets (
      id TEXT PRIMARY KEY,
      weights TEXT NOT NULL,
      trained_at TEXT NOT NULL,
      reviews_trained INTEGER NOT NULL DEFAULT 0,
      cards_trained INTEGER NOT NULL DEFAULT 0,
      before_log_loss REAL,
      after_log_loss REAL,
      steps INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      weights_version TEXT NOT NULL DEFAULT 'fsrs-6',
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      deleted_at TEXT
    );

    -- Durable suspend/bury state (preserved; seeded once from the legacy
    -- flashcards columns before that table is dropped below). INSERT OR
    -- IGNORE keeps existing overlay rows authoritative on re-migrations.
    CREATE TABLE IF NOT EXISTS card_state_overlays (
      flashcard_id TEXT PRIMARY KEY,
      suspended_at TEXT,
      buried_until TEXT,
      modified TEXT NOT NULL
    );

    ${
      canSeedOverlays
        ? `INSERT OR IGNORE INTO card_state_overlays (flashcard_id, suspended_at, buried_until, modified)
    SELECT id, suspended_at, buried_until, COALESCE(modified, datetime('now'))
    FROM flashcards
    WHERE suspended_at IS NOT NULL OR buried_until IS NOT NULL;`
        : ""
    }

    -- Drop and recreate decks/flashcards/deck_templates fresh (all rebuilt
    -- from the vault / template folder by sync).
    DROP TABLE IF EXISTS flashcards;
    DROP TABLE IF EXISTS decks;
    DROP TABLE IF EXISTS deck_templates;

    CREATE TABLE decks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      filepath TEXT NOT NULL UNIQUE,
      tag TEXT NOT NULL,
      last_reviewed TEXT,
      profile_id TEXT NOT NULL,
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      last_synced_mtime INTEGER NOT NULL DEFAULT 0,
      file_tags TEXT
    );

    CREATE TABLE deck_templates (
      id TEXT PRIMARY KEY,
      source_file TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      front_template TEXT NOT NULL DEFAULT '',
      front_type TEXT NOT NULL DEFAULT 'md',
      back_template TEXT NOT NULL DEFAULT '',
      back_type TEXT NOT NULL DEFAULT 'md',
      notes_template TEXT,
      notes_type TEXT,
      created TEXT NOT NULL,
      modified TEXT NOT NULL
    );

    CREATE TABLE flashcards (
      id TEXT PRIMARY KEY,
      deck_id TEXT NOT NULL,
      front TEXT NOT NULL,
      back TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('header-paragraph', 'table', 'cloze', 'image-occlusion', 'image-occlusion-v2', 'spatial', 'multiple-choice')),
      source_file TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      breadcrumb TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      cloze_text TEXT,
      cloze_order INTEGER,
      source_node_id TEXT,
      edge_id TEXT,
      hint TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL CHECK (state IN ('new', 'review')),
      due_date TEXT NOT NULL,
      interval REAL NOT NULL,
      repetitions INTEGER NOT NULL DEFAULT 0,
      difficulty REAL NOT NULL DEFAULT 5.0,
      stability REAL NOT NULL DEFAULT 0,
      lapses INTEGER NOT NULL DEFAULT 0,
      last_reviewed TEXT,
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      suspended_at TEXT,
      buried_until TEXT,
      template_row TEXT,
      anchor TEXT,
      note_position INTEGER,
      FOREIGN KEY (deck_id) REFERENCES decks(id) ON DELETE CASCADE
    );

    -- Custom decks table
    CREATE TABLE IF NOT EXISTS custom_decks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      deck_type TEXT NOT NULL DEFAULT 'manual',
      filter_definition TEXT,
      last_reviewed TEXT,
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      deleted_at TEXT
    );

    ${needsDeckType ? `
    ALTER TABLE custom_decks ADD COLUMN deck_type TEXT NOT NULL DEFAULT 'manual';
    ALTER TABLE custom_decks ADD COLUMN filter_definition TEXT;
    ` : ""}

    ${needsCustomDecksDeletedAt ? `
    ALTER TABLE custom_decks ADD COLUMN deleted_at TEXT;
    ` : ""}

    -- Custom deck cards junction table (many-to-many)
    CREATE TABLE IF NOT EXISTS custom_deck_cards (
      id TEXT PRIMARY KEY,
      custom_deck_id TEXT NOT NULL,
      flashcard_id TEXT NOT NULL,
      created TEXT NOT NULL,
      UNIQUE(custom_deck_id, flashcard_id),
      FOREIGN KEY (custom_deck_id) REFERENCES custom_decks(id) ON DELETE CASCADE,
      FOREIGN KEY (flashcard_id) REFERENCES flashcards(id) ON DELETE CASCADE
    );

    -- Custom deck card tombstones (local-only; tracks junction-table removals for sync log idempotency)
    CREATE TABLE IF NOT EXISTS custom_deck_card_tombstones (
      custom_deck_id TEXT NOT NULL,
      flashcard_id TEXT NOT NULL,
      removed_at_hlc TEXT NOT NULL,
      PRIMARY KEY (custom_deck_id, flashcard_id)
    );

    -- Sync log idempotency table (local-only; per-device high-water marks for applied ops)
    CREATE TABLE IF NOT EXISTS journal_state (
      source_device_id TEXT PRIMARY KEY,
      last_applied_seq INTEGER NOT NULL,
      last_applied_hlc TEXT NOT NULL,
      last_applied_at TEXT NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0
    );

    -- Durable anchor-key -> card-id bindings (preserved; never dropped here so
    -- rebuilt flashcards re-attach to their original ids and review history).
    CREATE TABLE IF NOT EXISTS anchor_bindings (
      anchor TEXT PRIMARY KEY,
      flashcard_id TEXT NOT NULL,
      created TEXT NOT NULL
    );

    -- Create indexes
    CREATE INDEX IF NOT EXISTS idx_deckprofiles_name ON deckprofiles(name);
    CREATE INDEX IF NOT EXISTS idx_deckprofiles_is_default ON deckprofiles(is_default);
    CREATE INDEX IF NOT EXISTS idx_profile_tag_mappings_profile ON profile_tag_mappings(profile_id);
    CREATE INDEX IF NOT EXISTS idx_profile_tag_mappings_tag ON profile_tag_mappings(tag);
    CREATE INDEX IF NOT EXISTS idx_decks_profile_id ON decks(profile_id);
    CREATE INDEX IF NOT EXISTS idx_decks_tag ON decks(tag);
    CREATE INDEX IF NOT EXISTS idx_deck_templates_source ON deck_templates(source_file);
    CREATE INDEX IF NOT EXISTS idx_flashcards_deck_id ON flashcards(deck_id);
    CREATE INDEX IF NOT EXISTS idx_flashcards_due_date ON flashcards(due_date);
    CREATE INDEX IF NOT EXISTS idx_flashcards_suspended ON flashcards(suspended_at);
    CREATE INDEX IF NOT EXISTS idx_flashcards_buried ON flashcards(buried_until);
    CREATE INDEX IF NOT EXISTS idx_review_sessions_deck_id ON review_sessions(deck_id);
    CREATE INDEX IF NOT EXISTS idx_review_logs_flashcard_id ON review_logs(flashcard_id);
    CREATE INDEX IF NOT EXISTS idx_review_logs_session_id ON review_logs(session_id);
    CREATE INDEX IF NOT EXISTS idx_review_logs_reviewed_at ON review_logs(reviewed_at);
    CREATE INDEX IF NOT EXISTS idx_flashcards_deck_due ON flashcards(deck_id, due_date);
    CREATE INDEX IF NOT EXISTS idx_review_logs_join ON review_logs(flashcard_id, reviewed_at);
    CREATE INDEX IF NOT EXISTS idx_flashcards_deck_front ON flashcards(deck_id, front);
    CREATE INDEX IF NOT EXISTS idx_flashcards_anchor ON flashcards(anchor);
    CREATE INDEX IF NOT EXISTS idx_anchor_bindings_flashcard ON anchor_bindings(flashcard_id);
    CREATE INDEX IF NOT EXISTS idx_custom_deck_cards_deck ON custom_deck_cards(custom_deck_id);
    CREATE INDEX IF NOT EXISTS idx_custom_deck_cards_card ON custom_deck_cards(flashcard_id);

    -- Tombstone indexes (so live-row scans stay cheap)
    CREATE INDEX IF NOT EXISTS idx_deckprofiles_live ON deckprofiles(deleted_at);
    CREATE INDEX IF NOT EXISTS idx_profile_tag_mappings_live ON profile_tag_mappings(deleted_at);
    CREATE INDEX IF NOT EXISTS idx_custom_decks_live ON custom_decks(deleted_at);
    CREATE INDEX IF NOT EXISTS idx_fsrs_weight_sets_live ON fsrs_weight_sets(deleted_at);
    CREATE INDEX IF NOT EXISTS idx_fsrs_weight_sets_trained_at ON fsrs_weight_sets(trained_at);

    -- Cram (drill) tables. Created here (not just in CREATE_TABLES_SQL) because the
    -- production worker migration path runs ONLY buildMigrationSQL — it never runs
    -- CREATE_TABLES_SQL afterward, so new tables must be materialized here to reach
    -- existing databases.
    CREATE TABLE IF NOT EXISTS cram_sessions (
      id TEXT PRIMARY KEY,
      deck_key TEXT NOT NULL,
      deck_kind TEXT NOT NULL CHECK (deck_kind IN ('file', 'group', 'custom')),
      started_at TEXT NOT NULL,
      ended_at TEXT,
      goal_total INTEGER NOT NULL DEFAULT 0,
      graduated_count INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL,
      modified TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cram_cards (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      flashcard_id TEXT NOT NULL,
      temp_state TEXT NOT NULL DEFAULT 'new' CHECK (temp_state IN ('new', 'review')),
      temp_stability REAL NOT NULL DEFAULT 0,
      temp_difficulty REAL NOT NULL DEFAULT 5.0,
      temp_interval REAL NOT NULL DEFAULT 0,
      temp_due_at TEXT NOT NULL,
      reps INTEGER NOT NULL DEFAULT 0,
      graduated_at TEXT,
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES cram_sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (flashcard_id) REFERENCES flashcards(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_cram_cards_queue ON cram_cards(session_id, graduated_at, temp_due_at);
    CREATE INDEX IF NOT EXISTS idx_cram_cards_flashcard ON cram_cards(flashcard_id);
    CREATE INDEX IF NOT EXISTS idx_cram_sessions_deck ON cram_sessions(deck_key);

    -- Exam tables. Created here (not just in CREATE_TABLES_SQL) because the
    -- production worker migration path runs ONLY buildMigrationSQL. Append-only,
    -- immutable once written; the session row is the commit marker for its
    -- answers. No enum CHECKs: these tables persist across versions, so a CHECK
    -- would force a rebuild the day a new value lands.
    CREATE TABLE IF NOT EXISTS exam_sessions (
      id TEXT PRIMARY KEY,
      deck_key TEXT NOT NULL,
      deck_kind TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      config_json TEXT NOT NULL,
      question_count INTEGER NOT NULL,
      correct_count INTEGER NOT NULL,
      score_pct REAL NOT NULL,
      passed INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS exam_answers (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      flashcard_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      question_type TEXT NOT NULL,
      grading_method TEXT NOT NULL,
      prompt TEXT NOT NULL,
      correct_answer TEXT NOT NULL,
      given_answer TEXT NOT NULL,
      is_correct INTEGER NOT NULL,
      time_ms INTEGER,
      created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_exam_sessions_deck ON exam_sessions(deck_key);
    CREATE INDEX IF NOT EXISTS idx_exam_answers_session ON exam_answers(session_id);

    -- AI workbench. A session is a source plus a selection plus everything that
    -- came out of it; a staged card is a proposal with a verdict and a lineage.
    -- Both are mutable and merge newer-wins by modified, like the cram tables,
    -- so a pile started on one device can be triaged on another.
    --
    -- No enum CHECKs: these persist across versions, so a CHECK would force a
    -- rebuild the day a new card type or origin lands; the writer enforces values.
    CREATE TABLE IF NOT EXISTS ai_sessions (
      id TEXT PRIMARY KEY,
      -- pdf | note | selection
      source_kind TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      -- The hash already computed for the OCR cache, so a resumed session finds
      -- its transcribed pages instead of paying for them twice.
      source_hash TEXT,
      -- JSON array of chapter ids, so Resume restores the tree as it was left.
      selected_ids TEXT NOT NULL DEFAULT '[]',
      deck_id TEXT,
      profile_id TEXT,
      model TEXT,
      spend_cents REAL NOT NULL DEFAULT 0,
      -- Append-only JSON log of prompts and answers: refinement adds a turn, it
      -- never rewrites one.
      turns TEXT NOT NULL DEFAULT '[]',
      archived INTEGER NOT NULL DEFAULT 0,
      touched_at TEXT NOT NULL,
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      notebook TEXT
    );

    -- Proposals, not cards. These never reach the vault until they are saved, so
    -- nothing here has a foreign key into flashcards: a staged card may never
    -- become one, and one that does outlives its session.
    CREATE TABLE IF NOT EXISTS ai_staged_cards (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      front TEXT NOT NULL,
      back TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      -- basic | cloze | reversed | occlusion | mcq
      card_type TEXT NOT NULL DEFAULT 'basic',
      -- MCQ only. options is a JSON array of strings; correct a JSON array of
      -- indices — one is single-answer, several is multi-select graded
      -- all-or-nothing.
      options TEXT,
      correct TEXT,
      explanation TEXT,
      -- Cached result of the local parse check, so a question is never saved only
      -- to be skipped later by the exam setup dialog.
      valid INTEGER,
      source_page INTEGER,
      section_idx INTEGER,
      concept_id TEXT,
      -- proposed | kept | saved | discarded | superseded. saved is terminal: the card is in
      -- the vault now, and a merge must never walk it back.
      status TEXT NOT NULL DEFAULT 'proposed',
      -- pass | flagged, plus a JSON array of rubric codes. NULL verdict means the
      -- critique has not run or could not — which is not the same as passing.
      rubric_verdict TEXT,
      rubric_codes TEXT,
      fix_proposal TEXT,
      -- Lineage. A split writes children and leaves the parent discarded; a
      -- rewrite keeps the original behind its replacement. Nothing is deleted, so
      -- what the AI replaced stays readable and a fix can be undone.
      parent_id TEXT,
      -- generate | chat_capture | split | rewrite | add_context
      origin TEXT NOT NULL DEFAULT 'generate',
      -- The front-text id this card would be saved under, checked against the
      -- destination deck before it is staged.
      dedup_hash TEXT,
      created TEXT NOT NULL,
      modified TEXT NOT NULL,
      source_key TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ai_staged_session ON ai_staged_cards(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_ai_staged_dedup ON ai_staged_cards(dedup_hash);
    CREATE INDEX IF NOT EXISTS idx_ai_sessions_touched ON ai_sessions(archived, touched_at);

    -- Examinable concepts extracted from a source, cached by its hash so one pass
    -- serves every session over that PDF.
    CREATE TABLE IF NOT EXISTS ai_source_concepts (
      id TEXT PRIMARY KEY,
      source_hash TEXT NOT NULL,
      page INTEGER NOT NULL,
      term TEXT NOT NULL,
      blurb TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL,
      modified TEXT NOT NULL
    );

    -- Which pages have been through extraction. Without this a page with no
    -- concepts is indistinguishable from one nobody has read, and a solutions page
    -- would be reported as a gap forever.
    CREATE TABLE IF NOT EXISTS ai_source_extractions (
      source_hash TEXT NOT NULL,
      page INTEGER NOT NULL,
      created TEXT NOT NULL,
      PRIMARY KEY (source_hash, page)
    );
    CREATE INDEX IF NOT EXISTS idx_ai_concepts_source ON ai_source_concepts(source_hash, page);

    ${DIRECTORY_TABLES_SQL}

    -- Set schema version
    PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};

    COMMIT;
    PRAGMA foreign_keys = ON;
  `;
}

// Migration helper functions

// SQL Query Constants
/** Exam decks are tested, not reviewed, so custom deck reviews leave their cards out. */
/** Ids of archived decks; their cards stay out of every queue and forecast. */
export const ARCHIVED_DECK_IDS = "SELECT deck_id FROM deck_archives WHERE archived_at IS NOT NULL";

/** Keeps archived decks' cards out of a query over flashcards. */
export const NOT_ARCHIVED = `deck_id NOT IN (${ARCHIVED_DECK_IDS})`;

/** A deck row with the time it was archived as its last column, null while it is studied. */
const DECK_ROW = "decks.*, (SELECT a.archived_at FROM deck_archives a WHERE a.deck_id = decks.id) AS archived_at";

/** Cards a custom deck review leaves out: exam decks are tested, not reviewed, and archived decks rest. */
export const CUSTOM_DECK_SERVES =
  "f.deck_id NOT IN (SELECT d.id FROM decks d JOIN deckprofiles p ON p.id = d.profile_id WHERE p.exam_enabled = 1 AND p.deleted_at IS NULL)" +
  ` AND f.${NOT_ARCHIVED}`;

// Review histories for replaying memories; seed marks a state an import wrote.
const MEMORY_REVIEWS = `SELECT flashcard_id, rating, reviewed_at, last_reviewed_at, old_state, old_stability, old_difficulty,
      (id GLOB 'log_migrate_*') AS seed, new_stability, new_difficulty
    FROM review_logs`;

/** The review history of the cards a subquery names, grouped by card and oldest first. */
export function memoryReviewsOf(cards: string): string {
  return `${MEMORY_REVIEWS} WHERE flashcard_id IN (${cards}) ORDER BY flashcard_id, reviewed_at ASC`;
}

export const SQL_QUERIES = {
  // AI workbench
  INSERT_AI_SESSION: `
    INSERT INTO ai_sessions (
      id, source_kind, source_ref, source_hash, selected_ids,
      deck_id, profile_id, model, spend_cents, turns,
      archived, touched_at, created, modified, notebook
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  // An upsert rather than REPLACE: the pile is rewritten whole on every save, and
  // REPLACE reset `created` and `modified` on every card, re-counting old cards as new.
  INSERT_AI_STAGED_CARD: `
    INSERT INTO ai_staged_cards (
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
      -- A writer that does not know the column sends NULL; that keeps what is there.
      source_key = COALESCE(excluded.source_key, ai_staged_cards.source_key),
      modified = CASE WHEN
        ai_staged_cards.session_id IS NOT excluded.session_id
        OR ai_staged_cards.front IS NOT excluded.front
        OR ai_staged_cards.back IS NOT excluded.back
        OR ai_staged_cards.notes IS NOT excluded.notes
        OR ai_staged_cards.card_type IS NOT excluded.card_type
        OR ai_staged_cards.options IS NOT excluded.options
        OR ai_staged_cards.correct IS NOT excluded.correct
        OR ai_staged_cards.explanation IS NOT excluded.explanation
        OR ai_staged_cards.valid IS NOT excluded.valid
        OR ai_staged_cards.source_page IS NOT excluded.source_page
        OR ai_staged_cards.section_idx IS NOT excluded.section_idx
        OR ai_staged_cards.concept_id IS NOT excluded.concept_id
        OR ai_staged_cards.status IS NOT excluded.status
        OR ai_staged_cards.rubric_verdict IS NOT excluded.rubric_verdict
        OR ai_staged_cards.rubric_codes IS NOT excluded.rubric_codes
        OR ai_staged_cards.fix_proposal IS NOT excluded.fix_proposal
        OR ai_staged_cards.parent_id IS NOT excluded.parent_id
        OR ai_staged_cards.origin IS NOT excluded.origin
        OR ai_staged_cards.dedup_hash IS NOT excluded.dedup_hash
        OR (excluded.source_key IS NOT NULL AND ai_staged_cards.source_key IS NOT excluded.source_key)
        THEN excluded.modified ELSE ai_staged_cards.modified END
  `,
  // Deck operations
  INSERT_DECK: `
    INSERT OR REPLACE INTO decks (
      id, name, filepath, tag, last_reviewed, profile_id, created, modified
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `,

  GET_DECK_BY_TAG: `SELECT ${DECK_ROW} FROM decks WHERE tag = ?`,

  GET_DECK_BY_FILEPATH: `SELECT ${DECK_ROW} FROM decks WHERE filepath = ?`,

  GET_DECK_BY_ID: `SELECT ${DECK_ROW} FROM decks WHERE id = ?`,

  GET_ALL_DECKS: `SELECT ${DECK_ROW} FROM decks ORDER BY name`,

  UPDATE_DECK_TIMESTAMP: `
    UPDATE decks
    SET modified = ?
    WHERE id = ?
  `,

  UPDATE_DECK_LAST_REVIEWED: `
    UPDATE decks
    SET last_reviewed = ?, modified = ?
    WHERE id = ?
  `,

  UPDATE_DECK_FILE_TAGS: `
    UPDATE decks
    SET file_tags = ?
    WHERE id = ?
  `,

  // Deck template cache (synced from the template folder)
  UPSERT_DECK_TEMPLATE: `
    INSERT OR REPLACE INTO deck_templates (
      id, source_file, tags, front_template, front_type,
      back_template, back_type, notes_template, notes_type, created, modified
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  GET_ALL_DECK_TEMPLATES: `SELECT * FROM deck_templates`,

  DELETE_DECK_TEMPLATE_BY_FILE: `DELETE FROM deck_templates WHERE source_file = ?`,

  UPDATE_DECK_TEMPLATE_SOURCE_FILE: `
    UPDATE deck_templates SET id = ?, source_file = ?, modified = ? WHERE source_file = ?
  `,

  // Local-per-device: tracks file.stat.mtime of the source markdown the
  // last time we parsed it. Used by the mtime gate in syncFlashcardsForDeck.
  GET_DECK_LAST_SYNCED_MTIME: `
    SELECT last_synced_mtime FROM decks WHERE id = ?
  `,

  UPDATE_DECK_LAST_SYNCED_MTIME: `
    UPDATE decks SET last_synced_mtime = ? WHERE id = ?
  `,

  // Used when a profile change forces a reparse: zeroes the mtime for every
  // deck pointing at the given profile so the next sync re-parses them.
  CLEAR_LAST_SYNCED_MTIME_BY_PROFILE: `
    UPDATE decks SET last_synced_mtime = 0 WHERE profile_id = ?
  `,

  RENAME_DECK: `
    UPDATE decks
    SET id = ?, name = ?, filepath = ?, modified = ?
    WHERE id = ?
  `,

  DELETE_DECK_BY_FILEPATH: `DELETE FROM decks WHERE filepath = ?`,

  DELETE_DECK: `DELETE FROM decks WHERE id = ?`,

  GET_DECKS_BY_TAG: `SELECT ${DECK_ROW} FROM decks WHERE tag = ? ORDER BY name`,

  // Profile operations
  INSERT_PROFILE: `
    INSERT INTO deckprofiles (
      id, name,
      has_new_cards_limit_enabled, new_cards_per_day,
      has_review_cards_limit_enabled, review_cards_per_day,
      header_level, review_order,
      learning_steps, relearning_steps,
      fsrs_request_retention, fsrs_profile,
      cloze_enabled, cloze_show_context,
      is_default, created, modified, extra_header_levels,
      exam_enabled, exam_settings,
      tts_voice, tts_rate, tts_lang, new_card_order, cloze_group_by_line, inline_cards, group_daily_limits, bury_related_cards
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  GET_PROFILE_BY_ID: `
    SELECT id, name, has_new_cards_limit_enabled, new_cards_per_day,
      has_review_cards_limit_enabled, review_cards_per_day,
      header_level, review_order, learning_steps, relearning_steps,
      fsrs_request_retention, fsrs_profile,
      cloze_enabled, cloze_show_context,
      is_default, created, modified, extra_header_levels,
      exam_enabled, exam_settings,
      tts_voice, tts_rate, tts_lang, new_card_order, cloze_group_by_line, inline_cards, group_daily_limits, bury_related_cards
    FROM deckprofiles WHERE id = ? AND deleted_at IS NULL
  `,

  GET_PROFILE_BY_NAME: `
    SELECT id, name, has_new_cards_limit_enabled, new_cards_per_day,
      has_review_cards_limit_enabled, review_cards_per_day,
      header_level, review_order, learning_steps, relearning_steps,
      fsrs_request_retention, fsrs_profile,
      cloze_enabled, cloze_show_context,
      is_default, created, modified, extra_header_levels,
      exam_enabled, exam_settings,
      tts_voice, tts_rate, tts_lang, new_card_order, cloze_group_by_line, inline_cards, group_daily_limits, bury_related_cards
    FROM deckprofiles WHERE name = ? AND deleted_at IS NULL
  `,

  GET_ALL_PROFILES: `
    SELECT id, name, has_new_cards_limit_enabled, new_cards_per_day,
      has_review_cards_limit_enabled, review_cards_per_day,
      header_level, review_order, learning_steps, relearning_steps,
      fsrs_request_retention, fsrs_profile,
      cloze_enabled, cloze_show_context,
      is_default, created, modified, extra_header_levels,
      exam_enabled, exam_settings,
      tts_voice, tts_rate, tts_lang, new_card_order, cloze_group_by_line, inline_cards, group_daily_limits, bury_related_cards
    FROM deckprofiles
    WHERE deleted_at IS NULL
    ORDER BY CASE WHEN is_default = 1 THEN 0 ELSE 1 END, name
  `,

  GET_DEFAULT_PROFILE: `
    SELECT id, name, has_new_cards_limit_enabled, new_cards_per_day,
      has_review_cards_limit_enabled, review_cards_per_day,
      header_level, review_order, learning_steps, relearning_steps,
      fsrs_request_retention, fsrs_profile,
      cloze_enabled, cloze_show_context,
      is_default, created, modified, extra_header_levels,
      exam_enabled, exam_settings,
      tts_voice, tts_rate, tts_lang, new_card_order, cloze_group_by_line, inline_cards, group_daily_limits, bury_related_cards
    FROM deckprofiles WHERE is_default = 1 AND deleted_at IS NULL LIMIT 1
  `,

  UPDATE_PROFILE: `
    UPDATE deckprofiles SET
      name = ?,
      has_new_cards_limit_enabled = ?, new_cards_per_day = ?,
      has_review_cards_limit_enabled = ?, review_cards_per_day = ?,
      header_level = ?, review_order = ?,
      learning_steps = ?, relearning_steps = ?,
      fsrs_request_retention = ?, fsrs_profile = ?,
      cloze_enabled = ?, cloze_show_context = ?,
      extra_header_levels = ?,
      exam_enabled = ?, exam_settings = ?,
      tts_voice = ?, tts_rate = ?, tts_lang = ?,
      new_card_order = ?, cloze_group_by_line = ?, inline_cards = ?, group_daily_limits = ?, bury_related_cards = ?,
      modified = ?
    WHERE id = ? AND deleted_at IS NULL
  `,

  // Soft delete: refuse to tombstone the default profile, set deleted_at and bump modified.
  // Pass the same ISO timestamp for both ? params.
  DELETE_PROFILE: `UPDATE deckprofiles SET deleted_at = ?, modified = ? WHERE id = ? AND is_default = 0 AND deleted_at IS NULL`,

  // Trained FSRS weight sets
  INSERT_WEIGHT_SET: `
    INSERT INTO fsrs_weight_sets (
      id, weights, trained_at, reviews_trained, cards_trained,
      before_log_loss, after_log_loss, steps, duration_ms, weights_version,
      created, modified, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  // Active set = newest live training run of a model this build schedules with.
  GET_ACTIVE_WEIGHT_SET: `
    SELECT id, weights, trained_at, reviews_trained, cards_trained,
      before_log_loss, after_log_loss, steps, duration_ms, weights_version,
      created, modified, deleted_at
    FROM fsrs_weight_sets
    WHERE deleted_at IS NULL
      AND weights_version IN (${SUPPORTED_WEIGHTS_VERSIONS.map((v) => `'${v}'`).join(", ")})
    ORDER BY trained_at DESC
    LIMIT 1
  `,

  GET_ALL_WEIGHT_SETS: `
    SELECT id, weights, trained_at, reviews_trained, cards_trained,
      before_log_loss, after_log_loss, steps, duration_ms, weights_version,
      created, modified, deleted_at
    FROM fsrs_weight_sets
    WHERE deleted_at IS NULL
    ORDER BY trained_at DESC
  `,

  // Reset to defaults: soft-delete every live weight set. Same ISO timestamp for both ? params.
  CLEAR_WEIGHT_SETS: `UPDATE fsrs_weight_sets SET deleted_at = ?, modified = ? WHERE deleted_at IS NULL`,

  // Live sets of a model older builds must not read: their deleted_at is HIDDEN_LIVE_SET. Param: weights_version.
  GET_LIVE_HIDDEN_WEIGHT_SETS: `
    SELECT id, weights, trained_at, reviews_trained, cards_trained,
      before_log_loss, after_log_loss, steps, duration_ms, weights_version,
      created, modified, deleted_at
    FROM fsrs_weight_sets
    WHERE weights_version = ? AND deleted_at = '${HIDDEN_LIVE_SET}'
    ORDER BY trained_at DESC
  `,

  // Params: deleted_at, modified, weights_version.
  CLEAR_HIDDEN_WEIGHT_SETS: `UPDATE fsrs_weight_sets SET deleted_at = ?, modified = ? WHERE weights_version = ? AND deleted_at = '${HIDDEN_LIVE_SET}'`,

  // A card's review history for replaying its memory, oldest first. Param: flashcard_id.
  GET_CARD_MEMORY_REVIEWS: `
    ${MEMORY_REVIEWS}
    WHERE flashcard_id = ?
    ORDER BY reviewed_at ASC
  `,

  // Every card's review history, grouped by card and oldest first.
  GET_ALL_MEMORY_REVIEWS: `
    ${MEMORY_REVIEWS}
    ORDER BY flashcard_id, reviewed_at ASC
  `,

  COUNT_DECKS_USING_PROFILE: `
    SELECT COUNT(*) as count FROM decks WHERE profile_id = ?
  `,

  RESET_DECKS_TO_DEFAULT_PROFILE: `
    UPDATE decks SET profile_id = ?, modified = ? WHERE profile_id = ?
  `,

  GET_DECKS_BY_PROFILE: `
    SELECT ${DECK_ROW} FROM decks WHERE profile_id = ? ORDER BY name
  `,

  // Profile tag mapping operations.
  // Inserts always clear deleted_at so a re-mapped tag after a soft-delete revives correctly.
  INSERT_PROFILE_TAG_MAPPING: `
    INSERT INTO profile_tag_mappings (id, profile_id, tag, created, deleted_at)
    VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT(tag) DO UPDATE SET
      id = excluded.id,
      profile_id = excluded.profile_id,
      created = excluded.created,
      deleted_at = NULL
  `,

  GET_TAG_MAPPINGS_FOR_PROFILE: `
    SELECT * FROM profile_tag_mappings WHERE profile_id = ? AND deleted_at IS NULL
  `,

  GET_ALL_TAG_MAPPINGS: `
    SELECT * FROM profile_tag_mappings WHERE deleted_at IS NULL
  `,

  GET_PROFILE_FOR_TAG: `
    SELECT * FROM profile_tag_mappings WHERE tag = ? AND deleted_at IS NULL
  `,

  // Soft delete. Pass an ISO timestamp.
  DELETE_TAG_MAPPING: `
    UPDATE profile_tag_mappings SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL
  `,

  // Soft delete all mappings owned by a profile.
  DELETE_TAG_MAPPINGS_FOR_PROFILE: `
    UPDATE profile_tag_mappings SET deleted_at = ? WHERE profile_id = ? AND deleted_at IS NULL
  `,

  // Flashcard operations
  INSERT_FLASHCARD: `
    INSERT OR REPLACE INTO flashcards (
      id, deck_id, front, back, type, source_file, content_hash, breadcrumb, notes,
      cloze_text, cloze_order, source_node_id, edge_id, hint,
      state, due_date, interval, repetitions,
      difficulty, stability, lapses, last_reviewed, created, modified, tags,
      suspended_at, buried_until, template_row
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  DELETE_FLASHCARD: `DELETE FROM flashcards WHERE id = ?`,

  UPDATE_FLASHCARD_DECK_IDS: `
    UPDATE flashcards SET deck_id = ? WHERE deck_id = ?
  `,

  GET_FLASHCARDS_BY_DECK: `SELECT * FROM flashcards WHERE deck_id = ? ORDER BY created, rowid`,

  GET_DUE_FLASHCARDS: `SELECT * FROM flashcards
    WHERE deck_id = ? AND due_date <= ?
      AND suspended_at IS NULL
      AND ${NOT_ARCHIVED}
      AND (buried_until IS NULL OR buried_until <= ?)
    ORDER BY due_date`,

  DELETE_FLASHCARDS_BY_FILE: `DELETE FROM flashcards WHERE source_file = ?`,

  SET_DECK_CARD_SOURCE_PATH: `UPDATE flashcards SET source_file = ? WHERE deck_id = ? AND source_file IS NOT ?`,

  // Points every note deck's cards at the deck's current path.
  REPAIR_CARD_SOURCE_PATHS: `
    UPDATE flashcards
    SET source_file = (SELECT d.filepath FROM decks d WHERE d.id = flashcards.deck_id)
    WHERE deck_id IN (SELECT id FROM decks WHERE filepath NOT LIKE 'decks-directory:%')
      AND source_file IS NOT (SELECT d.filepath FROM decks d WHERE d.id = flashcards.deck_id)
  `,

  GET_NEW_CARDS_FOR_REVIEW: `
    SELECT * FROM flashcards
    WHERE deck_id = ? AND due_date <= ? AND state = 'new'
      AND suspended_at IS NULL
      AND ${NOT_ARCHIVED}
      AND (buried_until IS NULL OR buried_until <= ?)
    ORDER BY due_date
  `,

  GET_REVIEW_CARDS_FOR_REVIEW: `
    SELECT * FROM flashcards
    WHERE deck_id = ? AND due_date <= ? AND state = 'review'
      AND suspended_at IS NULL
      AND ${NOT_ARCHIVED}
      AND (buried_until IS NULL OR buried_until <= ?)
    ORDER BY due_date
  `,

  // Review log operations
  INSERT_REVIEW_LOG: `
    INSERT INTO review_logs (
      id, flashcard_id, session_id, last_reviewed_at, shown_at, reviewed_at,
      rating, rating_label, time_elapsed_ms,
      old_state, old_repetitions, old_lapses, old_stability, old_difficulty,
      new_state, new_repetitions, new_lapses, new_stability, new_difficulty,
      old_interval_minutes, new_interval_minutes, old_due_at, new_due_at,
      elapsed_days, retrievability,
      request_retention, profile, maximum_interval_days, min_minutes,
      fsrs_weights_version, scheduler_version,
      note_model_id, card_template_id, content_hash, client
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  GET_LATEST_REVIEW_LOG: `
    SELECT
      rl.id, rl.flashcard_id, rl.last_reviewed_at, rl.shown_at, rl.reviewed_at,
      rl.rating, rl.rating_label, rl.time_elapsed_ms,
      rl.old_state, rl.old_repetitions, rl.old_lapses, rl.old_stability, rl.old_difficulty,
      rl.new_state, rl.new_repetitions, rl.new_lapses, rl.new_stability, rl.new_difficulty,
      rl.old_interval_minutes, rl.new_interval_minutes, rl.old_due_at, rl.new_due_at,
      rl.elapsed_days, rl.retrievability,
      rl.request_retention, rl.profile, rl.maximum_interval_days, rl.min_minutes,
      rl.fsrs_weights_version, rl.scheduler_version,
      rl.note_model_id, rl.card_template_id, rl.content_hash, rl.client
    FROM review_logs rl
    WHERE rl.flashcard_id = ?
    ORDER BY rl.reviewed_at DESC
    LIMIT 1
  `,

  // Migration helpers
  CHECK_EXISTING_TABLES: `
    SELECT name FROM sqlite_master
    WHERE type='table' AND name IN ('decks', 'flashcards', 'review_logs')
  `,

  // Review Session operations
  INSERT_REVIEW_SESSION: `
    INSERT INTO review_sessions (
      id, deck_id, started_at, ended_at, goal_total, done_unique
    ) VALUES (?, ?, ?, ?, ?, ?)
  `,

  GET_REVIEW_SESSION_BY_ID: `SELECT * FROM review_sessions WHERE id = ?`,

  UPDATE_REVIEW_SESSION_DONE_UNIQUE: `
    UPDATE review_sessions
    SET done_unique = ?
    WHERE id = ?
  `,

  UPDATE_REVIEW_SESSION_END: `
    UPDATE review_sessions
    SET ended_at = ?
    WHERE id = ?
  `,

  GET_ACTIVE_REVIEW_SESSION: `
    SELECT * FROM review_sessions
    WHERE deck_id = ? AND ended_at IS NULL
    ORDER BY started_at DESC
    LIMIT 1
  `,

  CHECK_CARD_REVIEWED_IN_SESSION: `
    SELECT COUNT(*) as count
    FROM review_logs
    WHERE session_id = ? AND flashcard_id = ?
  `,

  RESET_DECK_FLASHCARDS: `
    UPDATE flashcards SET
      state = 'new',
      due_date = datetime('now'),
      interval = 0,
      repetitions = 0,
      difficulty = 5.0,
      stability = 0,
      lapses = 0,
      last_reviewed = NULL,
      buried_until = NULL,
      modified = ?
    WHERE deck_id = ?
  `,

  DELETE_REVIEW_LOGS_FOR_DECK: `
    DELETE FROM review_logs
    WHERE flashcard_id IN (
      SELECT id FROM flashcards WHERE deck_id = ?
    )
  `,

  DELETE_REVIEW_SESSIONS_FOR_DECK: `
    DELETE FROM review_sessions WHERE deck_id = ?
  `,

  // Exam attempt operations (append-only; INSERT OR IGNORE keeps re-runs and
  // sync-op replays idempotent)
  INSERT_EXAM_SESSION: `
    INSERT OR IGNORE INTO exam_sessions (
      id, deck_key, deck_kind, started_at, ended_at, config_json,
      question_count, correct_count, score_pct, passed, duration_ms, created
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  INSERT_EXAM_ANSWER: `
    INSERT OR IGNORE INTO exam_answers (
      id, session_id, flashcard_id, ordinal, question_type, grading_method,
      prompt, correct_answer, given_answer, is_correct, time_ms, created
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  GET_EXAM_SESSIONS_FOR_DECK_KEY: `
    SELECT * FROM exam_sessions
    WHERE deck_key = ?
    ORDER BY ended_at DESC
    LIMIT ?
  `,

  GET_EXAM_ANSWERS_FOR_SESSION: `
    SELECT * FROM exam_answers
    WHERE session_id = ?
    ORDER BY ordinal ASC
  `,

  // Cram (drill) operations
  INSERT_CRAM_SESSION: `
    INSERT INTO cram_sessions (
      id, deck_key, deck_kind, started_at, ended_at, goal_total, graduated_count, created, modified
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  GET_CRAM_SESSION_BY_ID: `SELECT * FROM cram_sessions WHERE id = ?`,

  GET_ACTIVE_CRAM_SESSION_FOR_DECK: `
    SELECT * FROM cram_sessions
    WHERE deck_key = ? AND ended_at IS NULL
    ORDER BY started_at DESC
    LIMIT 1
  `,

  UPDATE_CRAM_SESSION_PROGRESS: `
    UPDATE cram_sessions
    SET graduated_count = ?, modified = ?
    WHERE id = ?
  `,

  UPDATE_CRAM_SESSION_END: `
    UPDATE cram_sessions
    SET ended_at = ?, modified = ?
    WHERE id = ?
  `,

  INSERT_CRAM_CARD: `
    INSERT OR IGNORE INTO cram_cards (
      id, session_id, flashcard_id, temp_state, temp_stability, temp_difficulty,
      temp_interval, temp_due_at, reps, graduated_at, created, modified
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,

  GET_CRAM_CARD_BY_ID: `SELECT * FROM cram_cards WHERE id = ?`,

  GET_NEXT_CRAM_CARD: `
    SELECT * FROM cram_cards
    WHERE session_id = ? AND graduated_at IS NULL
    ORDER BY temp_due_at ASC
    LIMIT 1
  `,

  COUNT_REMAINING_CRAM_CARDS: `
    SELECT COUNT(*) as count FROM cram_cards
    WHERE session_id = ? AND graduated_at IS NULL
  `,

  UPDATE_CRAM_CARD: `
    UPDATE cram_cards
    SET temp_state = ?, temp_stability = ?, temp_difficulty = ?,
        temp_interval = ?, temp_due_at = ?, reps = ?, modified = ?
    WHERE id = ?
  `,

  GRADUATE_CRAM_CARD: `
    UPDATE cram_cards
    SET graduated_at = ?, reps = ?, modified = ?
    WHERE id = ?
  `,

  RESTORE_CRAM_CARD: `
    UPDATE cram_cards
    SET temp_state = ?, temp_stability = ?, temp_difficulty = ?,
        temp_interval = ?, temp_due_at = ?, reps = ?, graduated_at = ?, modified = ?
    WHERE id = ?
  `,

  // Custom deck operations
  // A deleted deck with the same id is revived as the new deck.
  INSERT_CUSTOM_DECK: `
    INSERT INTO custom_decks (id, name, deck_type, filter_definition, last_reviewed, created, modified)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      deck_type = excluded.deck_type,
      filter_definition = excluded.filter_definition,
      last_reviewed = excluded.last_reviewed,
      created = excluded.created,
      modified = excluded.modified,
      deleted_at = NULL
    WHERE custom_decks.deleted_at IS NOT NULL
  `,

  // Deleted decks keep their row, so they give up the unique name for a live one.
  RELEASE_DELETED_CUSTOM_DECK_NAME: `
    UPDATE custom_decks SET name = id
    WHERE name = ? AND deleted_at IS NOT NULL AND id <> ?
  `,

  IS_CUSTOM_DECK_ID_LIVE: `SELECT 1 FROM custom_decks WHERE id = ? AND deleted_at IS NULL`,

  GET_CUSTOM_DECK_BY_ID: `SELECT * FROM custom_decks WHERE id = ? AND deleted_at IS NULL`,

  GET_CUSTOM_DECK_BY_NAME: `SELECT * FROM custom_decks WHERE name = ? AND deleted_at IS NULL`,

  GET_ALL_CUSTOM_DECKS: `SELECT * FROM custom_decks WHERE deleted_at IS NULL ORDER BY name`,

  UPDATE_CUSTOM_DECK: `
    UPDATE custom_decks SET name = ?, filter_definition = ?, modified = ?
    WHERE id = ? AND deleted_at IS NULL
  `,

  UPDATE_CUSTOM_DECK_LAST_REVIEWED: `
    UPDATE custom_decks SET last_reviewed = ?, modified = ?
    WHERE id = ? AND deleted_at IS NULL
  `,

  // Soft delete. Pass an ISO timestamp for both ? params.
  DELETE_CUSTOM_DECK: `UPDATE custom_decks SET deleted_at = ?, modified = ? WHERE id = ? AND deleted_at IS NULL`,

  // Custom deck card membership operations
  INSERT_CUSTOM_DECK_CARD: `
    INSERT OR IGNORE INTO custom_deck_cards (id, custom_deck_id, flashcard_id, created)
    VALUES (?, ?, ?, ?)
  `,

  DELETE_CUSTOM_DECK_CARD: `
    DELETE FROM custom_deck_cards
    WHERE custom_deck_id = ? AND flashcard_id = ?
  `,

  DELETE_ALL_CUSTOM_DECK_CARDS: `
    DELETE FROM custom_deck_cards WHERE custom_deck_id = ?
  `,

  GET_FLASHCARDS_FOR_CUSTOM_DECK: `
    SELECT f.* FROM flashcards f
    INNER JOIN custom_deck_cards cdc ON f.id = cdc.flashcard_id
    WHERE cdc.custom_deck_id = ?
    ORDER BY f.created
  `,

  GET_CUSTOM_DECKS_FOR_FLASHCARD: `
    SELECT cd.* FROM custom_decks cd
    INNER JOIN custom_deck_cards cdc ON cd.id = cdc.custom_deck_id
    WHERE cdc.flashcard_id = ? AND cd.deleted_at IS NULL
    ORDER BY cd.name
  `,

  GET_FLASHCARD_IDS_FOR_CUSTOM_DECK: `
    SELECT flashcard_id FROM custom_deck_cards
    WHERE custom_deck_id = ?
  `,

  // Custom deck stats
  COUNT_NEW_CARDS_CUSTOM_DECK: `
    SELECT COUNT(*) FROM flashcards f
    INNER JOIN custom_deck_cards cdc ON f.id = cdc.flashcard_id
    WHERE cdc.custom_deck_id = ? AND f.state = 'new' AND f.due_date <= ?
      AND f.suspended_at IS NULL
      AND (f.buried_until IS NULL OR f.buried_until <= ?)
      AND ${CUSTOM_DECK_SERVES}
  `,

  COUNT_DUE_CARDS_CUSTOM_DECK: `
    SELECT COUNT(*) FROM flashcards f
    INNER JOIN custom_deck_cards cdc ON f.id = cdc.flashcard_id
    WHERE cdc.custom_deck_id = ? AND f.state = 'review' AND f.due_date <= ?
      AND f.suspended_at IS NULL
      AND (f.buried_until IS NULL OR f.buried_until <= ?)
      AND ${CUSTOM_DECK_SERVES}
  `,

  COUNT_TOTAL_CARDS_CUSTOM_DECK: `
    SELECT COUNT(*) FROM custom_deck_cards WHERE custom_deck_id = ?
  `,

  // Custom deck review card selection
  GET_DUE_CARDS_FOR_CUSTOM_DECK: `
    SELECT f.* FROM flashcards f
    INNER JOIN custom_deck_cards cdc ON f.id = cdc.flashcard_id
    WHERE cdc.custom_deck_id = ? AND f.due_date <= ? AND f.state = 'review'
      AND f.suspended_at IS NULL
      AND (f.buried_until IS NULL OR f.buried_until <= ?)
      AND ${CUSTOM_DECK_SERVES}
    ORDER BY f.due_date ASC
  `,

  GET_NEW_CARDS_FOR_CUSTOM_DECK: `
    SELECT f.* FROM flashcards f
    INNER JOIN custom_deck_cards cdc ON f.id = cdc.flashcard_id
    WHERE cdc.custom_deck_id = ? AND f.due_date <= ? AND f.state = 'new'
      AND f.suspended_at IS NULL
      AND (f.buried_until IS NULL OR f.buried_until <= ?)
      AND ${CUSTOM_DECK_SERVES}
    ORDER BY f.due_date ASC
  `,

  RESET_CUSTOM_DECK_FLASHCARDS: `
    UPDATE flashcards SET
      state = 'new',
      due_date = datetime('now'),
      interval = 0,
      repetitions = 0,
      difficulty = 5.0,
      stability = 0,
      lapses = 0,
      last_reviewed = NULL,
      buried_until = NULL,
      modified = ?
    WHERE id IN (
      SELECT flashcard_id FROM custom_deck_cards WHERE custom_deck_id = ?
    )
  `,

  DELETE_REVIEW_LOGS_FOR_CUSTOM_DECK: `
    DELETE FROM review_logs
    WHERE flashcard_id IN (
      SELECT flashcard_id FROM custom_deck_cards WHERE custom_deck_id = ?
    )
  `,
};

// Backup table creation SQL - matches main database schema exactly
export const BACKUP_TABLES_SQL = `
  CREATE TABLE review_logs (
    id TEXT PRIMARY KEY,
    flashcard_id TEXT NOT NULL,
    session_id TEXT,
    last_reviewed_at TEXT NOT NULL,
    shown_at TEXT,
    reviewed_at TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK (rating IN (1, 2, 3, 4)),
    rating_label TEXT NOT NULL CHECK (rating_label IN ('again', 'hard', 'good', 'easy')),
    time_elapsed_ms INTEGER,
    old_state TEXT NOT NULL CHECK (old_state IN ('new', 'review')),
    old_repetitions INTEGER NOT NULL DEFAULT 0,
    old_lapses INTEGER NOT NULL DEFAULT 0,
    old_stability REAL NOT NULL DEFAULT 0,
    old_difficulty REAL NOT NULL DEFAULT 5.0,
    new_state TEXT NOT NULL CHECK (new_state IN ('new', 'review')),
    new_repetitions INTEGER NOT NULL DEFAULT 0,
    new_lapses INTEGER NOT NULL DEFAULT 0,
    new_stability REAL NOT NULL DEFAULT 2.5,
    new_difficulty REAL NOT NULL DEFAULT 5.0,
    old_interval_minutes INTEGER NOT NULL,
    new_interval_minutes INTEGER NOT NULL,
    old_due_at TEXT NOT NULL,
    new_due_at TEXT NOT NULL,
    elapsed_days REAL NOT NULL,
    retrievability REAL NOT NULL,
    request_retention REAL NOT NULL,
    profile TEXT NOT NULL DEFAULT 'STANDARD' CHECK (profile IN ('INTENSIVE', 'STANDARD', 'TRAINED')),
    maximum_interval_days INTEGER NOT NULL,
    min_minutes INTEGER NOT NULL,
    fsrs_weights_version TEXT NOT NULL,
    scheduler_version TEXT NOT NULL,
    note_model_id TEXT,
    card_template_id TEXT,
    content_hash TEXT,
    client TEXT,
    fsrs_weight_set_id TEXT
  );

  CREATE TABLE review_sessions (
    id TEXT PRIMARY KEY,
    deck_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    goal_total INTEGER NOT NULL,
    done_unique INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE fsrs_weight_sets (
    id TEXT PRIMARY KEY,
    weights TEXT NOT NULL,
    trained_at TEXT NOT NULL,
    reviews_trained INTEGER NOT NULL DEFAULT 0,
    cards_trained INTEGER NOT NULL DEFAULT 0,
    before_log_loss REAL,
    after_log_loss REAL,
    steps INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    weights_version TEXT NOT NULL DEFAULT 'fsrs-6',
    created TEXT NOT NULL,
    modified TEXT NOT NULL,
    deleted_at TEXT
  );
`;
