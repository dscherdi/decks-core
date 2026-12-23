import type {
  Flashcard,
  FlashcardType,
  FlashcardState,
  DeckProfile,
  DeckWithProfile,
  ReviewLog,
  DeckGroup,
  CustomDeckGroup,
  DeckOrGroup,
  CramRating,
  CramCard,
  NewCardOrder,
  ReviewOrder,
} from "../database/types";
import { isDeckGroup, isCustomDeck, parseNewCardOrder } from "../database/types";
import { newCardOrderBy } from "../database/note-order";
import { ARCHIVED_DECK_IDS, NOT_ARCHIVED } from "../database/schemas";
import type {
  IDatabaseService,
  ILogger,
  IBackupService,
  ISyncLog,
} from "../database/DatabaseService.interface";
import { FSRS, type RatingLabel, type SchedulingCard } from "../algorithm/fsrs";
import {
  getMinMinutesForProfile,
  getMaxIntervalDaysForProfile,
  usableTrainedWeights,
  type FSRSProfile,
} from "../algorithm/fsrs-weights";
import { activeModelSets, deckModel } from "../algorithm/deck-model";
import { fsrs7FromS90, fsrs7MemoryFromHistory, fsrs7Review, type Fsrs7Memory } from "../algorithm/fsrs7-memory";
import { nextDeck } from "./goal-days";
import { cardMemoryReviews } from "./memory-history";
import type { DayKind } from "./study-goal";
import { parseSteps } from "../utils/step-parser";
import { addCalendarDays, studyDayStart } from "../utils/date-utils";
import { yieldToUI } from "../utils/ui";
import { formatTime } from "../utils/formatting";
import { generateContentHash } from "../utils/hash";
import type { RateOp } from "./SyncLog.types";
import type { DecksSettings } from "../settings";
import { clozeActiveOrders, groupClozeRunByLine } from "../utils/cloze-lines";
import { buildLimitPools, type LimitPools, type StudiedToday } from "../utils/daily-limits";
import { isReverseCardId } from "./ReverseCards";

export interface SchedulerOptions {
  allowNew?: boolean;
}

export interface SchedulingPreview {
  again: SchedulingCard;
  hard: SchedulingCard;
  good: SchedulingCard;
  easy: SchedulingCard;
}

export interface SessionProgress {
  doneUnique: number;
  goalTotal: number;
  progress: number; // 0-100
}

export interface CramProgress {
  graduated: number;
  goalTotal: number;
  progress: number; // 0-100
}

/** A cram run's cards: graduated, rated but not graduated, and not rated yet. */
export interface CramBreakdown {
  learned: number;
  learning: number;
  unseen: number;
}

/** One session's choices; the profile keeps its own settings. */
export interface SessionOptions {
  /** Late cards fell due before today's study day began; today's since then. */
  cards?: "all" | "late" | "today" | "new";
  /** New cards this session may bring in, in place of the daily limit and the global cap. */
  newCards?: number;
  /** Reviews this session may take, in place of the daily limit and the global cap. */
  reviews?: number;
  /** The same with a number each for today's due cards and for late ones; one left out has no limit. */
  dueCards?: number;
  lateCards?: number;
  reviewOrder?: ReviewOrder;
  /** The session's length in minutes, in place of the setting. */
  minutes?: number;
  /** Cards due before this instant are the late ones, in place of the start of today's study day. */
  lateBefore?: string;
  /** What comes first; today's due, then late, then new cards otherwise. */
  order?: readonly DayKind[];
  /** New cards from every deck in step, or one deck after another. */
  decks?: "together" | "apart";
  /** Decks taken in step are compared by the new cards they gave since this instant. */
  since?: string;
  /** The order of new cards, in place of the profile's. */
  newOrder?: NewCardOrder;
}

type ReviewKind = Exclude<DayKind, "new">;
const REVIEW_KINDS: readonly ReviewKind[] = ["due", "late"];
/** A kind of cards with a number of its own in a session; "review" is due and late cards together. */
type CappedKind = DayKind | "review";

/** A group's deck and the profile whose daily limits it follows there. */
interface GroupMember {
  deckId: string;
  profile: DeckProfile;
}

export interface CramRateResult {
  graduated: boolean;
  interval: number; // minutes
}

// A card leaves the cram queue once a rating would schedule it >= 1 day out.
const CRAM_GRADUATION_MINUTES = 1440;

interface CramUndoEntry {
  sessionId: string;
  before: CramCard;
  /** Shared by the entries of one rating that covered several cards. */
  group?: number;
}

/** One step of a review: the cards one rating covers, and the clozes shown with them. */
export interface ClozeStep {
  /** Rated together; the first is the card shown. */
  cards: Flashcard[];
  /** Cloze orders blanked and revealed together. */
  activeOrders: number[];
}

interface ReviewGroup {
  logIds: Set<string>;
  cardIds: string[];
}

export interface NewSession {
  sessionId: string;
  deckFilePath: string;
}

/** An allowance a session counts some of its cards in: a custom deck's cards, or decks' cards up to `left`. */
interface Allowance {
  customId: string | null;
  deckIds: string[];
  left: number;
}

/**
 * Unified scheduler that consolidates all card selection and scheduling logic.
 * Handles deterministic card selection, FSRS-based interval calculation,
 * and atomic state updates with review logging.
 */
export class Scheduler {
  private db: IDatabaseService;
  private fsrs: FSRS;
  /** The FSRS-7 weights the deck last configured schedules with (setId null for the defaults); null when it uses FSRS-6. */
  private fsrs7: { setId: string | null; weights: number[] } | null = null;
  private currentSessionId: string | null = null;
  /** Cards buried or suspended in each session before being graded; they leave its goal. */
  private setAsideInSession = new Map<string, number>();
  /** Related cards a rating buried, by the rating's first log id, so its undo brings them back. */
  private buriedByLog = new Map<string, { sessionId: string | null; cardIds: string[]; setAside: number }>();
  /** Cram rows as they were before each rating, newest last; cleared when a cram run starts. */
  private cramUndoStack: CramUndoEntry[] = [];
  private cramGroupSeq = 0;
  /** Logs written by one rating of several cards, by each log id; cleared at session boundaries. */
  private reviewGroups = new Map<string, ReviewGroup>();
  private logger?: ILogger;
  private backupService: IBackupService;
  private settings: DecksSettings;
  private syncLog: ISyncLog | null = null;
  // Per-session deck+profile cache (constant during a session); cleared at session boundaries.
  private deckCache = new Map<string, DeckWithProfile>();
  /** The current review session's own options, if it was started with any. */
  private sessionOptions: SessionOptions | null = null;
  /** New cards each deck gave from the options' `since` until the session began. */
  private givenBefore = new Map<string, number>();
  /** The group or custom deck the current review session studies; null for one deck. */
  private sessionScope: { group: DeckGroup } | { custom: CustomDeckGroup } | null = null;

  constructor(
    db: IDatabaseService,
    settings: DecksSettings,
    backupService: IBackupService,
    logger?: ILogger
  ) {
    this.db = db;
    this.fsrs = new FSRS();
    this.logger = logger;
    this.backupService = backupService;
    this.settings = settings;
  }

  /**
   * Wire the sync log post-construction. Optional — when absent, rate()
   * just updates the local DB (the pre-Day-5 behavior). Plugin main.ts
   * injects the live SyncLog instance after both services are constructed.
   */
  setSyncLog(syncLog: ISyncLog): void {
    this.syncLog = syncLog;
  }

  private debugLog(message: string, data?: unknown): void {
    this.logger?.debug(message, data);
  }

  private perfLog(label: string, start: number): void {
    this.logger?.performance?.(`${label} in ${formatTime(performance.now() - start)}`);
  }

  /**
   * Start a new review session for a deck
   */
  async startReviewSession(
    deckId: string,
    now: Date = new Date(),
    sessionDurationMinutes?: number,
    options?: SessionOptions
  ): Promise<NewSession> {
    this.debugLog(`Starting review session for deck: ${deckId}`);
    this.sessionOptions = options ?? null;
    this.sessionScope = null;
    // Profiles may have changed since the last session.
    this.deckCache.clear();
    const deck = await this.db.getDeckWithProfile(deckId);
    if (!deck) {
      this.debugLog(`Error: Deck not found: ${deckId}`);
      throw new Error(`Deck not found: ${deckId}`);
    }
    this.debugLog(`Found deck: ${deck.name} (${deck.id})`);

    // Calculate goal total more accurately
    const dailyCounts = await this.db.getDailyReviewCounts(deckId, this.settings.review.nextDayStartsAt);
    // Include cards due within session duration for session goal calculation
    // This ensures cards that become due during the review session count towards the goal
    // Exam decks are tested, not reviewed.
    const exam = deck.profile.examEnabled === true;
    const dueCardCount =
      exam || !this.wantsDue() ? 0 : await this.countDueForSession(now, [deckId], sessionDurationMinutes);
    const newCardCount = exam || !this.wantsNew() ? 0 : await this.getNewCardCount(deckId);
    const globalDailyRemaining = this.sessionCaps() ? Infinity : await this.globalDailyRemaining();

    // Due review cards (applying the per-deck limit if configured).
    const reviewGoal =
      this.reviewCaps()
        ? Math.min(dueCardCount, options?.reviews ?? Infinity)
        : deck.profile.hasReviewCardsLimitEnabled
          ? Math.min(dueCardCount, Math.max(0, deck.profile.reviewCardsPerDay - dailyCounts.reviewCount))
          : dueCardCount;

    // New cards (applying the per-deck limit if configured).
    const newGoal =
      options?.newCards !== undefined
        ? Math.min(newCardCount, options.newCards)
        : deck.profile.hasNewCardsLimitEnabled
          ? Math.min(newCardCount, Math.max(0, deck.profile.newCardsPerDay - dailyCounts.newCount))
          : newCardCount;

    // Clamp the combined total by the global daily cap (new + review).
    const goalTotal = Math.min(reviewGoal + newGoal, globalDailyRemaining);

    // Ensure at least 1 for progress calculation
    const finalGoalTotal = Math.max(1, goalTotal);

    const sessionId = await this.db.createReviewSession({
      deckId,
      startedAt: now.toISOString(),
      endedAt: null,
      goalTotal: finalGoalTotal,
      doneUnique: 0,
    });

    this.debugLog(
      `Review session created: ${sessionId}, goal: ${finalGoalTotal}`
    );
    return {
      sessionId: sessionId,
      deckFilePath: deck?.filepath,
    };
  }

  /**
   * Get progress for a review session
   */
  async getSessionProgress(sessionId: string): Promise<SessionProgress | null> {
    const session = await this.db.getReviewSessionById(sessionId);
    if (!session) return null;

    const setAside = this.setAsideInSession.get(sessionId) ?? 0;
    const goalTotal = Math.max(session.doneUnique, session.goalTotal - setAside);
    const progress =
      goalTotal > 0 ? Math.min(100, (session.doneUnique / goalTotal) * 100) : 0;

    return {
      doneUnique: session.doneUnique,
      goalTotal,
      progress,
    };
  }

  /**
   * End a review session
   */
  async endReviewSession(sessionId: string): Promise<void> {
    this.deckCache.clear();
    await this.db.endReviewSession(sessionId);

    // Save db
    await this.save();
    // Trigger backup after session ends (if enabled in settings)
    if (this.settings.backup.enableAutoBackup) {
      try {
        await this.backupService.createBackup(this.db);
      } catch (error) {
        this.debugLog("Failed to create backup after session end:", error);
      }
    }
  }

  /**
   * Start a fresh review session for a deck (ends any existing session)
   */
  async startFreshSession(
    deckId: string,
    now: Date = new Date(),
    sessionDurationMinutes?: number,
    options?: SessionOptions
  ): Promise<NewSession> {
    // End any existing active session first
    const activeSession = await this.db.getActiveReviewSession(deckId);
    if (activeSession) {
      await this.db.endReviewSession(activeSession.id);
    }

    // Start a new session
    const newSession = await this.startReviewSession(deckId, now, sessionDurationMinutes, options);
    this.setCurrentSession(newSession.sessionId);

    return newSession;
  }

  /**
   * Set the current active session for tracking
   */
  setCurrentSession(sessionId: string | null): void {
    this.deckCache.clear(); // session boundary — re-read config next session
    this.reviewGroups.clear();
    this.currentSessionId = sessionId;
    // A session's own options and scope end with it, so later look-ups use the profiles again.
    if (sessionId === null) {
      this.sessionOptions = null;
      this.sessionScope = null;
    }
  }

  /**
   * Get the current active session
   */
  getCurrentSession(): string | null {
    return this.currentSessionId;
  }

  /** Suspend a card, taking out of the current session's goal what the session would still have served of it. */
  async suspendCard(cardId: string): Promise<void> {
    await this.setAsideAround(await this.ungradedDeckOf(cardId), () => this.db.suspendCard(cardId));
  }

  /** Bury a card until `untilIso`, taking it out of the current session's goal like suspend. */
  async buryCard(cardId: string, untilIso: string): Promise<void> {
    await this.setAsideAround(await this.ungradedDeckOf(cardId), () => this.db.buryCard(cardId, untilIso));
  }

  /** The card's deck, unless the session already graded it: a graded card is counted as done and stays in the goal. */
  private async ungradedDeckOf(cardId: string): Promise<string[]> {
    const sessionId = this.currentSessionId;
    if (sessionId && (await this.db.isCardReviewedInSession(sessionId, cardId))) return [];
    const card = await this.db.getFlashcardById(cardId);
    return card ? [card.deckId] : [];
  }

  /**
   * Runs a change that hides cards of `deckIds`, then takes from the session's goal what it would still
   * have served of them: other cards may take their places within an allowance. Returns the amount taken.
   */
  private async setAsideAround(deckIds: readonly string[], change: () => Promise<void>, now: Date = new Date()): Promise<number> {
    const sessionId = this.currentSessionId;
    if (!sessionId || deckIds.length === 0) {
      await change();
      return 0;
    }
    const plans: { kind: CappedKind; allowance: Allowance; before: number }[] = [];
    for (const kind of this.cappedKinds()) {
      for (const allowance of await this.allowancesFor(kind, deckIds)) {
        plans.push({ kind, allowance, before: await this.countServable(kind, allowance, now) });
      }
    }
    await change();
    let share = 0;
    for (const { kind, allowance, before } of plans) {
      const after = await this.countServable(kind, allowance, now);
      share += Math.max(0, Math.min(before, allowance.left) - Math.min(after, allowance.left));
    }
    if (share > 0) this.setAsideInSession.set(sessionId, (this.setAsideInSession.get(sessionId) ?? 0) + share);
    return share;
  }

  /** The allowances the session counts these decks' cards of one kind in: its own number, its group's pools, or each deck's limit. */
  private async allowancesFor(kind: CappedKind, deckIds: readonly string[]): Promise<Allowance[]> {
    const scope = this.sessionScope;
    if (scope && "custom" in scope) return [{ customId: scope.custom.id, deckIds: [], left: Infinity }];
    if (kind === "due" || kind === "late" || this.capOf(kind) !== undefined) {
      const all = scope ? (await this.groupMembers(scope.group)).map((member) => member.deckId) : [...deckIds];
      return [{ customId: null, deckIds: all, left: Math.max(0, await this.sessionLeft(kind)) }];
    }
    if (scope) {
      const limits = await this.groupLimits(await this.groupMembers(scope.group));
      const keys = new Set(deckIds.flatMap((id) => limits.poolOf.get(id) ?? []));
      return [...keys].flatMap((key) => {
        const pool = limits.pools.get(key);
        return pool ? [{ customId: null, deckIds: pool.deckIds, left: kind === "new" ? pool.newLeft : pool.reviewLeft }] : [];
      });
    }
    const out: Allowance[] = [];
    for (const deckId of new Set(deckIds)) {
      const deck = await this.getCachedDeck(deckId);
      if (!deck) continue;
      const { profile } = deck;
      const studied = await this.db.getDailyReviewCounts(deckId, this.settings.review.nextDayStartsAt);
      const left =
        kind === "new"
          ? profile.hasNewCardsLimitEnabled && profile.newCardsPerDay >= 0
            ? Math.max(0, profile.newCardsPerDay - studied.newCount)
            : Infinity
          : profile.hasReviewCardsLimitEnabled && profile.reviewCardsPerDay >= 0
            ? Math.max(0, profile.reviewCardsPerDay - studied.reviewCount)
            : Infinity;
      out.push({ customId: null, deckIds: [deckId], left });
    }
    return out;
  }

  /** New or due cards an allowance's decks could still serve the session now. */
  private async countServable(kind: CappedKind, allowance: Allowance, now: Date): Promise<number> {
    if (allowance.customId !== null) {
      return kind === "new"
        ? await this.db.countNewCardsCustomDeck(allowance.customId)
        : await this.db.countDueCardsCustomDeck(allowance.customId);
    }
    if (allowance.deckIds.length === 0) return 0;
    const placeholders = allowance.deckIds.map(() => "?").join(",");
    const visible = `suspended_at IS NULL AND ${NOT_ARCHIVED} AND (buried_until IS NULL OR buried_until <= ?)`;
    if (kind === "new") {
      const rows = await this.db.querySql<{ count: number }>(
        `SELECT COUNT(*) AS count FROM flashcards WHERE deck_id IN (${placeholders}) AND state = 'new' AND ${visible}`,
        [...allowance.deckIds, now.toISOString()],
        { asObject: true }
      );
      return rows[0]?.count ?? 0;
    }
    return await this.countDue(now, allowance.deckIds, kind === "review" ? undefined : [kind]);
  }

  /**
   * A card whose latest rating in the current session is Again, due before the session's window
   * closes. Offered only when nothing else is left; once recalled, it waits for its own due time.
   */
  private async getAgainCardInSession(now: Date): Promise<Flashcard | null> {
    const sessionId = this.currentSessionId;
    if (!sessionId) return null;
    const session = await this.db.getReviewSessionById(sessionId);
    if (!session || session.endedAt) return null;
    const windowEnd = new Date(new Date(session.startedAt).getTime() + this.sessionMinutes() * 60_000);
    const rows = await this.db.querySql(
      `SELECT * FROM flashcards
       WHERE id IN (
           SELECT flashcard_id FROM review_logs WHERE session_id = ?
           GROUP BY flashcard_id
           HAVING MAX(reviewed_at) = MAX(CASE WHEN rating = 1 THEN reviewed_at END)
         )
         AND due_date <= ?
         AND suspended_at IS NULL
         AND ${NOT_ARCHIVED}
         AND (buried_until IS NULL OR buried_until <= ?)
       ORDER BY due_date ASC LIMIT 1`,
      [sessionId, windowEnd.toISOString(), now.toISOString()]
    );
    return rows.length > 0 ? this.rowToFlashcard(rows[0]) : null;
  }

  /**
   * Get the next due card for review
   */
  async getNext(
    now: Date,
    deckId: string,
    options: { allowNew?: boolean } = {}
  ): Promise<Flashcard | null> {
    const getNextPerfStart = performance.now();
    this.debugLog(
      `Getting next card for deck: ${deckId}, allowNew: ${options.allowNew}`
    );

    const { allowNew = true } = options;

    // Load deck + daily counts once, then reuse for quota checks and selection.
    const deck = await this.getCachedDeck(deckId);
    if (!deck) return null;
    // Exam decks are tested, not reviewed.
    if (deck.profile.examEnabled) return null;
    const needsCounts =
      deck.profile.hasReviewCardsLimitEnabled ||
      deck.profile.hasNewCardsLimitEnabled;
    const dailyCounts = needsCounts
      ? await this.db.getDailyReviewCounts(
          deckId,
          this.settings.review.nextDayStartsAt
        )
      : null;

    // Global daily cap (new + review combined) — computed once, gates both.
    const globalRemaining = this.sessionCaps() ? Infinity : await this.globalDailyRemaining();
    const reviewQuota =
      this.reviewCaps()
        ? (await this.sessionLeft("review")) > 0
        : this.hasReviewCardQuota(deck, dailyCounts);
    const newQuota =
      this.sessionOptions?.newCards !== undefined
        ? (await this.sessionLeft("new")) > 0
        : this.hasNewCardQuota(deck, dailyCounts);
    const newFirst = this.newBefore("late");

    // First check for due cards with quota (per-deck AND the global daily cap)
    if (this.wantsDue() && reviewQuota && globalRemaining > 0) {
      this.debugLog(`Checking for due cards for deck: ${deckId}`);
      const dueCard = await this.getNextDueCard(now, [deckId], deck.profile.reviewOrder, newFirst ? ["due"] : undefined);
      if (dueCard) {
        this.debugLog(`Found due card: ${dueCard.id}`);
        this.perfLog("Scheduler.getNext", getNextPerfStart);
        return dueCard;
      }
      this.debugLog(`No due cards found for deck: ${deckId}`);
    } else {
      this.debugLog(`Review card quota exhausted for deck: ${deckId}`);
    }

    // If no due cards and new cards allowed, get next new card (also under cap)
    if (allowNew && this.wantsNew() && newQuota && globalRemaining > 0) {
      this.debugLog(`Checking for new cards for deck: ${deckId}`);
      const newCard = await this.getNextNewCard(deck);
      if (newCard) {
        this.debugLog(`Found new card: ${newCard.id}`);
        this.perfLog("Scheduler.getNext", getNextPerfStart);
        return newCard;
      }
      this.debugLog(`No new cards found for deck: ${deckId}`);
    } else if (!allowNew) {
      this.debugLog(`New cards not allowed for this request`);
    } else {
      this.debugLog(`New card quota exhausted for deck: ${deckId}`);
    }

    if (newFirst && this.wantsDue() && reviewQuota && globalRemaining > 0) {
      const lateCard = await this.getNextDueCard(now, [deckId], deck.profile.reviewOrder, ["late"]);
      if (lateCard) return lateCard;
    }

    const again = await this.getAgainCardInSession(now);
    if (again) {
      this.perfLog("Scheduler.getNext", getNextPerfStart);
      return again;
    }

    this.debugLog(`No cards available for deck: ${deckId}`);
    this.perfLog("Scheduler.getNext", getNextPerfStart);
    return null;
  }

  /**
   * Preview scheduling outcomes for all four ratings without mutations
   */
  async preview(cardOrId: string | Flashcard): Promise<SchedulingPreview | null> {
    const card =
      typeof cardOrId === "string"
        ? await this.db.getFlashcardById(cardOrId)
        : cardOrId;
    if (!card) return null;

    const deck = await this.getCachedDeck(card.deckId);
    if (!deck) return null;

    await this.updateFSRSForDeck(deck);

    const ratings: RatingLabel[] = ["again", "hard", "good", "easy"];
    const preview: Partial<SchedulingPreview> = {};
    const now = new Date();

    const { cards } = await this.outcomes(card, deck, now);
    for (const rating of ratings) {
      const updatedCard = cards[rating];
      preview[rating] = {
        dueDate: updatedCard.dueDate,
        interval: updatedCard.interval,
        repetitions: updatedCard.repetitions,
        stability: updatedCard.stability,
        difficulty: updatedCard.difficulty,
        state: updatedCard.state,
        dueInDays: updatedCard.interval < 1440 ? undefined : this.studyDaysUntil(now, new Date(updatedCard.dueDate)),
      };
    }

    return preview as SchedulingPreview;
  }

  /**
   * Rate a card and update its state atomically with session tracking
   */
  async rate(
    cardOrId: string | Flashcard,
    rating: RatingLabel,
    timeElapsed?: number,
    shownAt?: Date
  ): Promise<Flashcard> {
    const ratePerfStart = performance.now();
    const cardId = typeof cardOrId === "string" ? cardOrId : cardOrId.id;
    this.debugLog(`Rating card ${cardId} with rating: ${rating}`);
    const card =
      typeof cardOrId === "string"
        ? await this.db.getFlashcardById(cardOrId)
        : cardOrId;
    if (!card) {
      this.debugLog(`Error: Card not found: ${cardId}`);
      throw new Error(`Card not found: ${cardId}`);
    }
    const now = new Date();
    const { updated, logId } = await this.rateCard(card, rating, timeElapsed, shownAt, now);
    await this.buryRelatedAfter([card], logId, now);
    this.perfLog("Scheduler.rate", ratePerfStart);
    return updated;
  }

  /**
   * Rate cards shown together with one rating. Each card gets its own FSRS update,
   * log and sync op; the time spent is split between them, and one undo takes back all.
   */
  async rateGroup(
    cards: readonly Flashcard[],
    rating: RatingLabel,
    timeElapsed?: number,
    shownAt?: Date
  ): Promise<Flashcard[]> {
    if (cards.length === 1) return [await this.rate(cards[0], rating, timeElapsed, shownAt)];
    const now = new Date();
    const shown = shownAt ?? (timeElapsed ? new Date(now.getTime() - timeElapsed) : undefined);
    const share = timeElapsed === undefined ? undefined : Math.round(timeElapsed / Math.max(1, cards.length));
    const rated: Flashcard[] = [];
    const logIds: string[] = [];
    for (const card of cards) {
      const { updated, logId } = await this.rateCard(card, rating, share, shown, now);
      rated.push(updated);
      logIds.push(logId);
    }
    if (cards.length > 1) {
      const group: ReviewGroup = { logIds: new Set(logIds), cardIds: cards.map((card) => card.id) };
      for (const logId of logIds) this.reviewGroups.set(logId, group);
    }
    await this.buryRelatedAfter(cards, logIds[0], now);
    return rated;
  }

  private async rateCard(
    card: Flashcard,
    rating: RatingLabel,
    timeElapsed: number | undefined,
    shownAt: Date | undefined,
    now: Date
  ): Promise<{ updated: Flashcard; logId: string }> {
    const deck = await this.getCachedDeck(card.deckId);
    if (!deck) {
      this.debugLog(`Error: Deck not found: ${card.deckId}`);
      throw new Error(`Deck not found: ${card.deckId}`);
    }

    this.debugLog(
      `Found card: ${card.front.substring(0, 50)}... in deck: ${deck.name}`
    );
    const activeWeightSetId = await this.updateFSRSForDeck(deck);
    const fsrs7 = this.fsrs7;

    // Calculate new card state
    const oldCard = { ...card };
    const elapsedDays = this.getElapsedDays(card, now);
    const outcomes = await this.outcomes(card, deck, now);
    const updatedCard = outcomes.cards[rating];
    const retrievability = outcomes.recall ?? this.calculateRetrievability(card, elapsedDays);

    // Check if this is the first time reviewing this card in the session
    let isFirstReviewInSession = false;
    if (this.currentSessionId) {
      isFirstReviewInSession = !(await this.db.isCardReviewedInSession(
        this.currentSessionId,
        card.id
      ));

      // Update session progress if first review
      if (isFirstReviewInSession) {
        const session = await this.db.getReviewSessionById(
          this.currentSessionId
        );
        if (session) {
          const newDoneUnique = session.doneUnique + 1;
          await this.db.updateReviewSessionDoneUnique(
            this.currentSessionId,
            newDoneUnique
          );
        }
      }
    }

    // Create review log entry
    const reviewLog: Omit<ReviewLog, "id"> = {
      flashcardId: card.id,
      sessionId: this.currentSessionId || undefined,
      lastReviewedAt: oldCard.lastReviewed || oldCard.dueDate,
      shownAt: shownAt
        ? shownAt.toISOString()
        : timeElapsed
          ? new Date(now.getTime() - timeElapsed).toISOString()
          : now.toISOString(),
      reviewedAt: now.toISOString(),
      rating: this.ratingToNumber(rating) as 1 | 2 | 3 | 4,
      ratingLabel: rating,
      timeElapsedMs: timeElapsed || 0,

      // Pre-state
      oldState: oldCard.state,
      oldRepetitions: oldCard.repetitions || 0,
      oldLapses: oldCard.lapses || 0,
      oldStability: oldCard.stability || 0,
      oldDifficulty: oldCard.difficulty || 0,

      // Post-state
      newState: updatedCard.state,
      newRepetitions: updatedCard.repetitions,
      newLapses: updatedCard.lapses,
      newStability: updatedCard.stability,
      newDifficulty: updatedCard.difficulty,

      // Intervals & due times
      oldIntervalMinutes: oldCard.interval,
      newIntervalMinutes: updatedCard.interval,
      oldDueAt: oldCard.dueDate,
      newDueAt: updatedCard.dueDate,

      // Derived values
      elapsedDays,
      retrievability,

      // Configuration context
      requestRetention: deck.profile.fsrs.requestRetention,
      profile: deck.profile.fsrs.profile,
      maximumIntervalDays: getMaxIntervalDaysForProfile(
        deck.profile.fsrs.profile
      ),
      minMinutes: getMinMinutesForProfile(deck.profile.fsrs.profile),
      fsrsWeightsVersion: this.getWeightsHash(deck.profile.fsrs.profile, fsrs7 !== null),
      schedulerVersion: "1.0",

      // Trained weight set used (TRAINED profile only)
      fsrsWeightSetId: activeWeightSetId,

      // Content context
      contentHash: card.contentHash,
    };

    // Update card state and create review log (no save during review).
    // Generate the log id up front so the same id flows into both the local
    // row and the sync log op payload — other devices then INSERT OR IGNORE
    // on the same PK and stay consistent.
    const logId = `log_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;

    await this.db.updateFlashcard(updatedCard.id, {
      state: updatedCard.state,
      dueDate: updatedCard.dueDate,
      interval: updatedCard.interval,
      repetitions: updatedCard.repetitions,
      difficulty: updatedCard.difficulty,
      stability: updatedCard.stability,
      lapses: updatedCard.lapses,
      lastReviewed: updatedCard.lastReviewed,
    });

    await yieldToUI();

    await this.db.insertReviewLog({ ...reviewLog, id: logId });

    if (this.syncLog) {
      const op: RateOp = {
        o: "rate",
        p: {
          c: updatedCard.id,
          st: updatedCard.stability,
          d: updatedCard.difficulty,
          due: updatedCard.dueDate,
          rep: updatedCard.repetitions,
          lap: updatedCard.lapses,
          state: updatedCard.state,
          lastReviewed: updatedCard.lastReviewed ?? now.toISOString(),
          interval: updatedCard.interval,
          log: {
            id: logId,
            flashcardId: reviewLog.flashcardId,
            sessionId: reviewLog.sessionId ?? null,
            lastReviewedAt: reviewLog.lastReviewedAt,
            shownAt: reviewLog.shownAt ?? null,
            reviewedAt: reviewLog.reviewedAt,
            rating: reviewLog.rating,
            ratingLabel: reviewLog.ratingLabel,
            timeElapsedMs: reviewLog.timeElapsedMs ?? null,
            oldState: reviewLog.oldState,
            oldRepetitions: reviewLog.oldRepetitions,
            oldLapses: reviewLog.oldLapses,
            oldStability: reviewLog.oldStability,
            oldDifficulty: reviewLog.oldDifficulty,
            newState: reviewLog.newState,
            newRepetitions: reviewLog.newRepetitions,
            newLapses: reviewLog.newLapses,
            newStability: reviewLog.newStability,
            newDifficulty: reviewLog.newDifficulty,
            oldIntervalMinutes: reviewLog.oldIntervalMinutes,
            newIntervalMinutes: reviewLog.newIntervalMinutes,
            oldDueAt: reviewLog.oldDueAt,
            newDueAt: reviewLog.newDueAt,
            elapsedDays: reviewLog.elapsedDays,
            retrievability: reviewLog.retrievability,
            requestRetention: reviewLog.requestRetention,
            profile: reviewLog.profile,
            maximumIntervalDays: reviewLog.maximumIntervalDays,
            minMinutes: reviewLog.minMinutes,
            fsrsWeightsVersion: reviewLog.fsrsWeightsVersion,
            schedulerVersion: reviewLog.schedulerVersion,
            noteModelId: reviewLog.noteModelId ?? null,
            cardTemplateId: reviewLog.cardTemplateId ?? null,
            contentHash: reviewLog.contentHash ?? null,
            client: reviewLog.client ?? null,
            fsrsWeightSetId: reviewLog.fsrsWeightSetId ?? null,
          },
        },
      };
      this.syncLog.append(op);
    }

    return { updated: updatedCard, logId };
  }

  /**
   * Undo the most recent review in the current session, restoring the card's
   * pre-review FSRS state and removing the review log entry. Returns the
   * restored card, or null if there's nothing to undo.
   */
  async undoLastReview(): Promise<Flashcard | null> {
    return (await this.undoLastReviewGroup())[0] ?? null;
  }

  /** Undo the latest rating with every card it covered; returns those cards restored, in rating order. */
  async undoLastReviewGroup(): Promise<Flashcard[]> {
    const sessionId = this.currentSessionId;
    if (!sessionId) return [];

    const log = await this.db.getLatestReviewLogForSession(sessionId);
    if (!log) return [];

    const group = this.reviewGroups.get(log.id);
    if (!group) {
      const restored = await this.undoReviewLog(sessionId, log);
      return restored ? [restored] : [];
    }
    const undone = new Set<string>();
    let latest: ReviewLog | null = log;
    while (latest && group.logIds.has(latest.id)) {
      this.reviewGroups.delete(latest.id);
      const restored = await this.undoReviewLog(sessionId, latest);
      if (restored) undone.add(restored.id);
      latest = await this.db.getLatestReviewLogForSession(sessionId);
    }
    const cards: Flashcard[] = [];
    for (const id of group.cardIds) {
      const card = undone.has(id) ? await this.db.getFlashcardById(id) : null;
      if (card) cards.push(card);
    }
    return cards;
  }

  private async undoReviewLog(sessionId: string, log: ReviewLog): Promise<Flashcard | null> {
    await this.unburyRelatedOf(log.id);
    const card = await this.db.getFlashcardById(log.flashcardId);
    if (!card) {
      this.debugLog(
        `Undo: card ${log.flashcardId} not found, removing orphan log ${log.id}`
      );
      await this.db.deleteReviewLogById(log.id);
      return null;
    }

    await this.db.updateFlashcard(card.id, {
      state: log.oldState,
      dueDate: log.oldDueAt,
      interval: log.oldIntervalMinutes,
      repetitions: log.oldRepetitions,
      difficulty: log.oldDifficulty,
      stability: log.oldStability,
      lapses: log.oldLapses,
      lastReviewed: log.lastReviewedAt || null,
    });

    const reviewCount = await this.db.countCardReviewsInSession(sessionId, card.id);
    if (reviewCount === 1) {
      const session = await this.db.getReviewSessionById(sessionId);
      if (session) {
        const nextDoneUnique = Math.max(0, session.doneUnique - 1);
        await this.db.updateReviewSessionDoneUnique(sessionId, nextDoneUnique);
      }
    }

    await this.db.deleteReviewLogById(log.id);

    // Sync the undo. If the matching `rate` op is still buffered (the
    // common case — undo usually fires seconds after the rate, well within
    // the 2s flush debounce), drop it and emit nothing. Other devices
    // never see either op — the cleanest possible outcome. If it has
    // already flushed, emit a `rate_undo` so they revert their copy.
    if (this.syncLog) {
      const cancelled = this.syncLog.cancelBufferedRate?.(log.id) ?? false;
      if (!cancelled) {
        this.syncLog.append({ o: "rate_undo", p: { logId: log.id } });
      }
    }

    return await this.db.getFlashcardById(card.id);
  }

  async hasUndoableReview(): Promise<boolean> {
    if (!this.currentSessionId) return false;
    const log = await this.db.getLatestReviewLogForSession(
      this.currentSessionId
    );
    return log !== null;
  }

  /**
   * Save all pending changes to disk
   */
  async save(): Promise<void> {
    await yieldToUI();
    await this.db.save();
    await yieldToUI();
  }

  /**
   * Peek at the next N due cards without mutations
   */
  async peekDue(now: Date, deckId: string, limit = 10): Promise<Flashcard[]> {
    this.debugLog(`Peeking at due cards for deck: ${deckId}, limit: ${limit}`);
    const deck = await this.db.getDeckWithProfile(deckId);
    if (!deck) return [];

    let query = `
      SELECT * FROM flashcards
      WHERE deck_id = ? AND due_date <= ? AND state = 'review'
        AND suspended_at IS NULL
        AND ${NOT_ARCHIVED}
        AND (buried_until IS NULL OR buried_until <= ?)
    `;
    const params = [deckId, now.toISOString(), now.toISOString()];

    // Apply review order from deck configuration
    if (deck.profile.reviewOrder === "random") {
      query += " ORDER BY RANDOM() LIMIT ?";
    } else {
      // Default: due-date order (oldest due first)
      query += " ORDER BY due_date ASC, last_reviewed ASC LIMIT ?";
    }
    params.push(limit.toString());

    const results = await this.db.querySql(query, params);
    const dueCards = results.map((row) => this.rowToFlashcard(row));
    this.debugLog(`Found ${dueCards.length} due cards for deck: ${deckId}`);
    return dueCards;
  }

  /**
   * Get milliseconds until next card is due
   */
  async timeToNext(now: Date, deckId: string): Promise<number | null> {
    const query = `
      SELECT MIN(due_date) as next_due
      FROM flashcards
      WHERE deck_id = ? AND due_date > ?
        AND suspended_at IS NULL
        AND ${NOT_ARCHIVED}
        AND (buried_until IS NULL OR buried_until <= ?)
      ORDER BY due_date ASC
      LIMIT 1
    `;

    const results = await this.db.querySql(query, [deckId, now.toISOString(), now.toISOString()]);
    const nextDue = results.length > 0 ? results[0][0] : null;

    if (!nextDue) {
      return null;
    }

    const nextDueDate = new Date(nextDue as string);
    return Math.max(0, nextDueDate.getTime() - now.getTime());
  }

  // Private helper methods

  // Deck+profile, reusing the per-session cache (only while a session is active).
  private async getCachedDeck(deckId: string): Promise<DeckWithProfile | null> {
    if (this.currentSessionId) {
      const cached = this.deckCache.get(deckId);
      if (cached) return cached;
    }
    const deck = await this.db.getDeckWithProfile(deckId);
    if (deck && this.currentSessionId) this.deckCache.set(deckId, deck);
    return deck;
  }

  private async getNextDueCard(
    now: Date,
    deckIds: readonly string[],
    reviewOrder: ReviewOrder,
    only?: readonly ReviewKind[]
  ): Promise<Flashcard | null> {
    const kinds: ReviewKind[] = [];
    for (const kind of only ?? REVIEW_KINDS) if ((await this.sessionLeft(kind)) > 0) kinds.push(kind);
    if (deckIds.length === 0 || kinds.length === 0) return null;
    const filter = this.dueFilter(now, kinds);
    const order = this.dueOrder(now, reviewOrder, deckIds);
    const query = `
      SELECT * FROM flashcards
      WHERE deck_id IN (${deckIds.map(() => "?").join(",")}) AND due_date <= ? AND state = 'review'
        AND suspended_at IS NULL
        AND ${NOT_ARCHIVED}
        AND (buried_until IS NULL OR buried_until <= ?)${filter.sql}${order.sql}
    `;
    const params = [...deckIds, now.toISOString(), now.toISOString(), ...filter.params, ...order.params];

    const results = await this.db.querySql(query, params);
    return results.length > 0 ? this.rowToFlashcard(results[0]) : null;
  }

  private async getNextNewCard(deck: DeckWithProfile): Promise<Flashcard | null> {
    const now = new Date().toISOString();
    const order = newCardOrderBy(this.sessionOptions?.newOrder ?? parseNewCardOrder(deck.profile.newCardOrder));
    const query = `
      SELECT * FROM flashcards
      WHERE deck_id = ? AND state = 'new'
        AND suspended_at IS NULL
        AND ${NOT_ARCHIVED}
        AND (buried_until IS NULL OR buried_until <= ?)
      ${order.sql} LIMIT 1
    `;
    const params = [deck.id, now, ...order.params];

    const results = await this.db.querySql(query, params);
    const flashcards = results.map((row) => this.rowToFlashcard(row));
    return flashcards.length > 0 ? flashcards[0] : null;
  }

  /** The options the current review session started with. */
  getSessionOptions(): SessionOptions | null {
    return this.sessionOptions;
  }

  private sessionMinutes(): number {
    return this.sessionOptions?.minutes ?? this.settings.review.sessionDuration;
  }

  /** A session's own numbers stand in for the daily limits and the global cap. */
  private sessionCaps(): boolean {
    return this.sessionOptions?.newCards !== undefined || this.reviewCaps();
  }

  /** Whether the session has numbers of its own for reviews, together or by kind. */
  private reviewCaps(): boolean {
    return this.sessionOptions?.reviews !== undefined || this.splitCaps();
  }

  private splitCaps(): boolean {
    return this.sessionOptions?.dueCards !== undefined || this.sessionOptions?.lateCards !== undefined;
  }

  private capOf(kind: CappedKind): number | undefined {
    const options = this.sessionOptions;
    if (kind === "new") return options?.newCards;
    if (kind === "review") return options?.reviews;
    return kind === "due" ? options?.dueCards : options?.lateCards;
  }

  /** The kinds the session's goal is counted in. */
  private cappedKinds(): CappedKind[] {
    const reviews: CappedKind[] = this.splitCaps() ? REVIEW_KINDS.filter((kind) => this.wantsKind(kind)) : ["review"];
    return [...(this.wantsNew() ? (["new"] as const) : []), ...(this.wantsDue() ? reviews : [])];
  }

  private wantsDue(): boolean {
    return this.sessionOptions?.cards !== "new";
  }

  private wantsNew(): boolean {
    const cards = this.sessionOptions?.cards;
    return cards === undefined || cards === "all" || cards === "new";
  }

  private wantsKind(kind: ReviewKind): boolean {
    const cards = this.sessionOptions?.cards ?? "all";
    return cards === "all" || cards === (kind === "due" ? "today" : "late");
  }

  /** Whether new cards come before this kind of reviews. */
  private newBefore(kind: ReviewKind): boolean {
    const order = this.sessionOptions?.order;
    return order !== undefined && order.indexOf("new") < order.indexOf(kind);
  }

  /** Cards due before this instant are the session's late ones. */
  private lateCutoff(now: Date): string {
    return this.sessionOptions?.lateBefore ?? this.getStudyDayStart(now, this.settings.review.nextDayStartsAt);
  }

  /** The due-date filter for these kinds of reviews, within the cards the session was started for. */
  private dueFilter(now: Date, kinds: readonly ReviewKind[] = REVIEW_KINDS): { sql: string; params: string[] } {
    const wanted = kinds.filter((kind) => this.wantsKind(kind));
    if (wanted.length === REVIEW_KINDS.length) return { sql: "", params: [] };
    if (wanted.length === 0) return { sql: " AND 0", params: [] };
    return { sql: ` AND due_date ${wanted[0] === "late" ? "<" : ">="} ?`, params: [this.lateCutoff(now)] };
  }

  /** Today's due cards first, so they don't fall behind too, then late ones, oldest first; a goal may turn that round. */
  private dueOrder(now: Date, reviewOrder: ReviewOrder, deckIds: readonly string[] = []): { sql: string; params: string[] } {
    const options = this.sessionOptions;
    const random = (options?.reviewOrder ?? reviewOrder) === "random";
    if (random && !options?.order) return { sql: " ORDER BY RANDOM() LIMIT 1", params: [] };
    const lateFirst = options?.order !== undefined && options.order.indexOf("late") < options.order.indexOf("due");
    const apart = options?.decks === "apart" && deckIds.length > 1;
    const rank = apart ? ` CASE deck_id ${deckIds.map((_, index) => `WHEN ? THEN ${index}`).join(" ")} END,` : "";
    return {
      sql: ` ORDER BY CASE WHEN due_date < ? THEN ${lateFirst ? 0 : 1} ELSE ${lateFirst ? 1 : 0} END,${rank} ${
        random ? "RANDOM()" : "due_date ASC, last_reviewed ASC"
      } LIMIT 1`,
      params: [this.lateCutoff(now), ...(apart ? deckIds : [])],
    };
  }

  /** Cards rated so far in the current session, by the kind they had when they first came up. */
  private async sessionStudied(): Promise<Record<CappedKind, number>> {
    if (!this.currentSessionId) return { new: 0, review: 0, due: 0, late: 0 };
    const rows = await this.db.querySql<{ fresh: number; cards: number; late: number }>(
      `SELECT COUNT(DISTINCT CASE WHEN old_state = 'new' THEN flashcard_id END) AS fresh,
         COUNT(DISTINCT flashcard_id) AS cards,
         COUNT(DISTINCT CASE WHEN old_state = 'review' AND old_due_at < ? THEN flashcard_id END) AS late
       FROM review_logs WHERE session_id = ?`,
      [this.lateCutoff(new Date()), this.currentSessionId],
      { asObject: true }
    );
    const { fresh = 0, cards = 0, late = 0 } = rows[0] ?? {};
    const review = cards - fresh;
    return { new: fresh, review, due: review - late, late };
  }

  /** Cards of a kind the session's own number still allows; reviews by kind count in both. */
  private async sessionLeft(kind: CappedKind): Promise<number> {
    const cap = this.capOf(kind);
    return cap === undefined ? Infinity : cap - (await this.sessionStudied())[kind];
  }

  // Pure given the deck + day's counts; dailyCounts is null when no limit is set.
  private hasNewCardQuota(
    deck: DeckWithProfile,
    dailyCounts: { newCount: number; reviewCount: number } | null
  ): boolean {
    if (!deck.profile.hasNewCardsLimitEnabled) return true; // unlimited
    return (dailyCounts?.newCount ?? 0) < deck.profile.newCardsPerDay;
  }

  private hasReviewCardQuota(
    deck: DeckWithProfile,
    dailyCounts: { newCount: number; reviewCount: number } | null
  ): boolean {
    if (!deck.profile.hasReviewCardsLimitEnabled) return true; // unlimited
    return (dailyCounts?.reviewCount ?? 0) < deck.profile.reviewCardsPerDay;
  }

  /**
   * Cards (new + review) still allowed today under the global daily cap across
   * ALL decks combined. `Infinity` when the cap is disabled or set to 0.
   */
  private async globalDailyRemaining(): Promise<number> {
    const r = this.settings.review;
    if (!r.hasGlobalReviewCap || !(r.globalReviewCapAmount > 0)) return Infinity;
    const done = await this.db.countCardsStudiedTodayAllDecks(r.nextDayStartsAt);
    return Math.max(0, r.globalReviewCapAmount - done);
  }

  /**
   * Configure the FSRS instance for a deck. The TRAINED profile applies the active
   * trained weight set (newest live row in the DB); if none exists it falls back to the
   * shipped standard weights. Returns the active weight-set id (or null) so the caller can
   * stamp it on the review log.
   */
  private async updateFSRSForDeck(deck: DeckWithProfile): Promise<string | null> {
    const model = deckModel(deck.profile.fsrs.profile, await activeModelSets(this.db));
    this.fsrs7 = model.model === "fsrs-7" ? { setId: model.setId, weights: model.weights } : null;
    // FSRS-6 still serves cram and due dates; a set this build can't read falls back to the standard weights.
    const weights6 = deck.profile.fsrs.profile === "TRAINED" ? usableTrainedWeights(await this.db.getActiveTrainedWeightSet()) : undefined;
    this.fsrs.updateParameters({
      requestRetention: deck.profile.fsrs.requestRetention,
      profile: deck.profile.fsrs.profile,
      weights: weights6,
      nextDayStartsAt: this.settings.review.nextDayStartsAt,
    });
    return model.setId;
  }

  /** A card's FSRS-7 memory before a review: replayed from its history, else seeded from its stored state. */
  private async fsrs7MemoryOf(card: Flashcard, weights: number[]): Promise<Fsrs7Memory | null> {
    if (card.state === "new") return null;
    const replayed = fsrs7MemoryFromHistory(await cardMemoryReviews(this.db, card.id), weights);
    if (replayed) return replayed;
    const lastReviewed = card.lastReviewed ? Date.parse(card.lastReviewed) : Number.NaN;
    if (!(card.stability > 0) || !Number.isFinite(lastReviewed)) return null;
    return { state: fsrs7FromS90(card.stability, card.difficulty, weights), lastReviewedAt: lastReviewed };
  }

  /** The card after an FSRS-7 review; its stability holds S90, as FSRS-6 stability means. */
  private fsrs7Update(
    card: Flashcard,
    rating: RatingLabel,
    now: Date,
    memory: Fsrs7Memory | null,
    weights: number[],
    deck: DeckWithProfile
  ): { card: Flashcard; recall: number } {
    const ratingNum = this.ratingToNumber(rating) as 1 | 2 | 3 | 4;
    const outcome = fsrs7Review(memory, ratingNum, now.getTime(), deck.profile.fsrs.requestRetention, weights);
    const minMinutes = getMinMinutesForProfile(deck.profile.fsrs.profile);
    const maxMinutes = getMaxIntervalDaysForProfile(deck.profile.fsrs.profile) * 1440;
    const raw = outcome.intervalDays * 1440;
    const interval = Number.isFinite(raw) ? Math.min(Math.max(raw, minMinutes), maxMinutes) : minMinutes;
    const isNew = card.state === "new";
    return {
      card: {
        ...card,
        state: "review",
        dueDate: this.fsrs.dueAfter(now, interval).toISOString(),
        interval,
        difficulty: outcome.state.difficulty,
        repetitions: isNew ? 1 : (card.repetitions || 0) + 1,
        stability: outcome.s90,
        lapses: (isNew ? 0 : card.lapses || 0) + (ratingNum === 1 ? 1 : 0),
        lastReviewed: now.toISOString(),
        modified: now.toISOString(),
      },
      recall: outcome.recall,
    };
  }

  /**
   * Every rating's outcome at `now`, step overrides applied, with Hard, Good and Easy each at least a study day apart
   * once they reach a day; `recall` is FSRS-7's chance at the review, else null.
   */
  private async outcomes(
    card: Flashcard,
    deck: DeckWithProfile,
    now: Date
  ): Promise<{ cards: Record<RatingLabel, Flashcard>; recall: number | null }> {
    const fsrs7 = this.fsrs7;
    const memory = fsrs7 ? await this.fsrs7MemoryOf(card, fsrs7.weights) : null;
    let recall: number | null = null;
    const scheduled = (rating: RatingLabel): Flashcard => {
      if (!fsrs7) return this.applyStepOverride(card, rating, deck, this.fsrs.updateCard(card, rating, now), now);
      const review = this.fsrs7Update(card, rating, now, memory, fsrs7.weights, deck);
      recall = review.recall;
      return this.applyStepOverride(card, rating, deck, review.card, now);
    };
    const cards: Record<RatingLabel, Flashcard> = {
      again: scheduled("again"),
      hard: scheduled("hard"),
      good: scheduled("good"),
      easy: scheduled("easy"),
    };
    const order: RatingLabel[] = ["hard", "good", "easy"];
    for (let i = 1; i < order.length; i++) {
      const before = cards[order[i - 1]];
      const after = cards[order[i]];
      if (before.interval < 1440 || after.interval < 1440) continue;
      const day = this.studyDaysUntil(now, new Date(before.dueDate));
      if (this.studyDaysUntil(now, new Date(after.dueDate)) > day) continue;
      const due = this.getStudyDayStartAfterDays(now, day + 1, this.settings.review.nextDayStartsAt);
      const minutes = (Date.parse(due) - now.getTime()) / 60000;
      cards[order[i]] = { ...after, dueDate: due, interval: Math.max(after.interval, minutes) };
    }
    return { cards, recall };
  }

  /** Study days from `now`'s to the one `due` falls in. */
  private studyDaysUntil(now: Date, due: Date): number {
    const rollover = this.settings.review.nextDayStartsAt;
    const from = new Date(this.getStudyDayStart(now, rollover));
    const to = new Date(this.getStudyDayStart(due, rollover));
    const calendar = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    return Math.round((calendar(to) - calendar(from)) / 86_400_000);
  }

  private getElapsedDays(card: Flashcard, now: Date): number {
    if (!card.lastReviewed) return 0;

    const lastReview = new Date(card.lastReviewed);
    return Math.max(0, (now.getTime() - lastReview.getTime()) / 86400000);
  }

  /** Recall chance at the review, on the deck's own forgetting curve (its trained decay included). */
  private calculateRetrievability(
    card: Flashcard,
    elapsedDays: number
  ): number {
    if (!card.stability || card.state === "new") return 1;
    return this.fsrs.forgettingCurve(elapsedDays, card.stability);
  }

  private ratingToNumber(rating: RatingLabel): number {
    const ratingMap: Record<RatingLabel, number> = {
      again: 1,
      hard: 2,
      good: 3,
      easy: 4,
    };
    return ratingMap[rating];
  }

  private getWeightsHash(profile: FSRSProfile, fsrs7: boolean): string {
    return `${profile}-${fsrs7 ? "v7" : "v6"}`;
  }

  /** Due cards of these kinds the decks can serve until the session's window closes. */
  private async countDue(
    now: Date,
    deckIds: readonly string[],
    kinds?: readonly ReviewKind[],
    sessionDurationMinutes = 25
  ): Promise<number> {
    const windowEnd = new Date(now.getTime() + sessionDurationMinutes * 60 * 1000);
    const filter = this.dueFilter(now, kinds);
    const results = await this.db.querySql<{ count: number }>(
      `SELECT COUNT(*) as count
       FROM flashcards
       WHERE deck_id IN (${deckIds.map(() => "?").join(",")}) AND due_date <= ? AND state = 'review'
         AND suspended_at IS NULL
         AND ${NOT_ARCHIVED}
         AND (buried_until IS NULL OR buried_until <= ?)${filter.sql}`,
      [...deckIds, windowEnd.toISOString(), now.toISOString(), ...filter.params],
      { asObject: true }
    );
    return results[0]?.count || 0;
  }

  /** Reviews a session starts with: all due cards, or as many of each kind as its own numbers allow. */
  private async countDueForSession(now: Date, deckIds: readonly string[], sessionDurationMinutes?: number): Promise<number> {
    if (deckIds.length === 0) return 0;
    if (!this.splitCaps()) return await this.countDue(now, deckIds, undefined, sessionDurationMinutes);
    let count = 0;
    for (const kind of REVIEW_KINDS) {
      count += Math.min(this.capOf(kind) ?? Infinity, await this.countDue(now, deckIds, [kind], sessionDurationMinutes));
    }
    return count;
  }

  private async getNewCardCount(deckId: string): Promise<number> {
    const now = new Date().toISOString();
    const query = `
    SELECT COUNT(*) as count
    FROM flashcards
    WHERE deck_id = ? AND state = 'new'
      AND suspended_at IS NULL
      AND ${NOT_ARCHIVED}
      AND (buried_until IS NULL OR buried_until <= ?)
  `;
    const results = await this.db.querySql<{ count: number }>(query, [deckId, now], {
      asObject: true,
    });
    return results[0]?.count || 0;
  }

  /**
   * Convert database row to Flashcard object (same logic as DatabaseService)
   */
  private rowToFlashcard(row: unknown[]): Flashcard {
    const tagsRaw = (row[24] as string) || "";
    const tags = tagsRaw === "" ? [] : tagsRaw.split(",").filter((t) => t.length > 0);
    return {
      id: row[0] as string,
      deckId: row[1] as string,
      front: row[2] as string,
      back: row[3] as string,
      type: row[4] as FlashcardType,
      sourceFile: row[5] as string,
      contentHash: row[6] as string,
      breadcrumb: row[7] as string,
      notes: (row[8] as string) || "",
      clozeText: (row[9] as string) ?? null,
      clozeOrder: (row[10] as number) ?? null,
      sourceNodeId: (row[11] as string) ?? null,
      edgeId: (row[12] as string) ?? null,
      hint: (row[13] as string) || "",
      state: row[14] as FlashcardState,
      dueDate: row[15] as string,
      interval: row[16] as number,
      repetitions: row[17] as number,
      difficulty: row[18] as number,
      stability: row[19] as number,
      lapses: row[20] as number,
      lastReviewed: row[21] as string | null,
      created: row[22] as string,
      modified: row[23] as string,
      tags,
      suspendedAt: (row[25] as string) ?? null,
      buriedUntil: (row[26] as string) ?? null,
      templateRow: row[27] ? JSON.parse(row[27] as string) : null,
      anchor: (row[28] as string) ?? null,
    };
  }

  /** A note's other due or new clozes; `dueBy` moves the due cutoff past `now`. */
  async getClozeSiblings(card: Flashcard, now: Date, dueBy: Date = now): Promise<Flashcard[]> {
    // Siblings share the same note: same front AND back (all of a note's clozes
    // carry identical front/back, only cloze_order/text differ). Matching on
    // front alone would merge unrelated notes that happen to share a header.
    const query = `
      SELECT * FROM flashcards
      WHERE deck_id = ? AND front = ? AND back = ? AND type IN ('cloze', 'image-occlusion', 'image-occlusion-v2')
        AND id != ?
        AND ((state IN ('review', 'relearning') AND due_date <= ?) OR state = 'new')
        AND suspended_at IS NULL
        AND ${NOT_ARCHIVED}
        AND (buried_until IS NULL OR buried_until <= ?)
      ORDER BY cloze_order ASC
    `;
    const rows = await this.db.querySql<unknown[]>(query, [
      card.deckId,
      card.front,
      card.back,
      card.id,
      dueBy.toISOString(),
      now.toISOString(),
    ]);
    return rows.map((row) => this.rowToFlashcard(row as unknown[]));
  }

  /** The note's other cards due by the end of today: its other clozes and masks, and its reverse or note card. */
  async getRelatedCardsDueToday(card: Flashcard, now: Date = new Date()): Promise<string[]> {
    const cloze = card.type === "cloze" || card.type === "image-occlusion" || card.type === "image-occlusion-v2";
    const rows = await this.db.querySql<{ id: string }>(
      `SELECT id FROM flashcards
       WHERE deck_id = ? AND id != ?
         AND suspended_at IS NULL
         AND ${NOT_ARCHIVED}
         AND (buried_until IS NULL OR buried_until <= ?)
         AND (state = 'new' OR (state = 'review' AND due_date < ?))
         AND ((? = 1 AND front = ? AND back = ? AND type IN ('cloze', 'image-occlusion', 'image-occlusion-v2'))
           OR (front = ? AND back = ? AND (substr(id, 1, 6) = 'rcard_') = ?))`,
      [
        card.deckId,
        card.id,
        now.toISOString(),
        this.getBuryUntilForNextDay(now),
        cloze ? 1 : 0,
        card.front,
        card.back,
        card.back,
        card.front,
        isReverseCardId(card.id) ? 0 : 1,
      ],
      { asObject: true }
    );
    return rows.map((row) => row.id);
  }

  /** Whether the card's profile buries a note's other cards once one is answered. */
  async buriesRelatedCards(card: Flashcard): Promise<boolean> {
    const deck = await this.getCachedDeck(card.deckId);
    return deck?.profile.buryRelatedCards === true;
  }

  /** Buries the related cards due today of the cards one rating covered, when their profile asks for it. */
  private async buryRelatedAfter(rated: readonly Flashcard[], logId: string | undefined, now: Date): Promise<void> {
    const first = rated[0];
    if (!first || !logId || !(await this.buriesRelatedCards(first))) return;
    const covered = new Set(rated.map((card) => card.id));
    const ids = new Set<string>();
    for (const card of rated) {
      for (const id of await this.getRelatedCardsDueToday(card, now)) if (!covered.has(id)) ids.add(id);
    }
    if (ids.size === 0) return;
    const sessionId = this.currentSessionId;
    const setAside = await this.setAsideAround(
      [first.deckId],
      () => this.db.batchBuryCards([...ids], this.getBuryUntilForNextDay(now)),
      now
    );
    this.buriedByLog.set(logId, { sessionId, cardIds: [...ids], setAside });
  }

  /** Brings back the related cards a rating buried, and their place in the session's goal. */
  private async unburyRelatedOf(logId: string): Promise<void> {
    const buried = this.buriedByLog.get(logId);
    if (!buried) return;
    this.buriedByLog.delete(logId);
    await this.db.batchUnburyCards(buried.cardIds);
    if (buried.sessionId && buried.setAside > 0) {
      const left = (this.setAsideInSession.get(buried.sessionId) ?? 0) - buried.setAside;
      this.setAsideInSession.set(buried.sessionId, Math.max(0, left));
    }
  }

  /** Whether the card's profile hides, reveals and rates the clozes on one line together. */
  async groupsClozesByLine(card: Flashcard): Promise<boolean> {
    if (card.type !== "cloze") return false;
    const deck = await this.getCachedDeck(card.deckId);
    return deck?.profile.clozeGroupByLine === true;
  }

  /**
   * The note's clozes reviewed back to back from `card`, as steps, `card`'s first; a step is a line when
   * its profile groups by line, and line-mates due by `card`'s own due time join it so an Again comes back whole.
   */
  async getClozeSteps(card: Flashcard, now: Date): Promise<ClozeStep[]> {
    // Burying related cards asks one step now; the rest wait for another day.
    const siblings = (await this.buriesRelatedCards(card)) ? [] : await this.getClozeSiblings(card, now);
    const grouped = await this.groupsClozesByLine(card);
    if (!grouped) {
      return [card, ...siblings].map((c) => ({ cards: [c], activeOrders: [c.clozeOrder ?? 0] }));
    }
    const activeOrders = clozeActiveOrders(card, true);
    const dueBy = new Date(Math.max(now.getTime(), new Date(card.dueDate).getTime() || 0));
    const mates = (await this.getClozeSiblings(card, now, dueBy)).filter(
      (mate) => mate.type === "cloze" && mate.clozeOrder !== null && activeOrders.includes(mate.clozeOrder)
    );
    const first: ClozeStep = { cards: [card, ...mates], activeOrders };
    const taken = new Set(first.cards.map((c) => c.id));
    const rest = groupClozeRunByLine(
      siblings.filter((c) => !taken.has(c.id)),
      true
    ).map((cards) => ({ cards, activeOrders: clozeActiveOrders(cards[0], true) }));
    return [first, ...rest];
  }

  async getClozeGroupSize(card: Flashcard): Promise<number> {
    const query = `
      SELECT COUNT(*) FROM flashcards
      WHERE deck_id = ? AND front = ? AND back = ? AND type IN ('cloze', 'image-occlusion', 'image-occlusion-v2')
    `;
    const rows = await this.db.querySql<unknown[]>(query, [
      card.deckId,
      card.front,
      card.back,
    ]);
    if (rows.length === 0) return 1;
    const count = Number((rows[0] as unknown[])[0]);
    return Number.isFinite(count) && count > 0 ? count : 1;
  }

  /**
   * Calculates the start of the current Study Day in UTC
   *
   * A "Study Day" begins at local midnight + nextDayStartsAt hours.
   * This allows late-night sessions (e.g., 2 AM) to count toward the previous day.
   *
   * @param now - Current time
   * @param nextDayStartsAt - Hour offset (0-23) when study day rolls over
   * @returns ISO string of Study Day start in UTC
   *
   * @example
   * // If nextDayStartsAt = 4 and local time is 2025-01-15 03:30:00
   * // Returns 2025-01-14 04:00:00 in local time converted to UTC
   * // If local time is 2025-01-15 05:00:00
   * // Returns 2025-01-15 04:00:00 in local time converted to UTC
   */
  private getStudyDayStart(now: Date, nextDayStartsAt: number): string {
    const localMidnight = new Date(now);
    localMidnight.setHours(0, 0, 0, 0);

    const studyDayStart = new Date(localMidnight);
    studyDayStart.setHours(nextDayStartsAt, 0, 0, 0);

    // If current time is before the study day rollover, use previous day
    if (now < studyDayStart) {
      studyDayStart.setDate(studyDayStart.getDate() - 1);
    }

    return studyDayStart.toISOString();
  }

  /**
   * Calculates the end of the current Study Day in UTC
   *
   * @param now - Current time
   * @param nextDayStartsAt - Hour offset (0-23) when study day rolls over
   * @returns ISO string of Study Day end in UTC
   */
  private getStudyDayEnd(now: Date, nextDayStartsAt: number): string {
    const start = new Date(this.getStudyDayStart(now, nextDayStartsAt));
    start.setHours(start.getHours() + 24);
    return start.toISOString();
  }

  /**
   * Calculates the start of a future Study Day (N days from now)
   *
   * @param now - Current time
   * @param daysFromNow - Number of days to add
   * @param nextDayStartsAt - Hour offset when study day rolls over
   * @returns ISO string of target Study Day start in UTC
   *
   * @example
   * // Calculate study day 7 days from now
   * const futureStudyDay = this.getStudyDayStartAfterDays(new Date(), 7, 4);
   */
  private getStudyDayStartAfterDays(
    now: Date,
    daysFromNow: number,
    nextDayStartsAt: number
  ): string {
    const currentStart = new Date(this.getStudyDayStart(now, nextDayStartsAt));
    currentStart.setDate(currentStart.getDate() + daysFromNow);
    return currentStart.toISOString();
  }

  /**
   * ISO timestamp when a card buried "today" should reappear. Always the
   * start of the next study day per settings.review.nextDayStartsAt — matches
   * how the rest of the plugin defines a study day for quota counting.
   */
  getBuryUntilForNextDay(now: Date = new Date()): string {
    return this.getStudyDayStartAfterDays(
      now,
      1,
      this.settings.review.nextDayStartsAt
    );
  }

  async startReviewSessionForDeckGroup(
    deckGroup: DeckGroup,
    now: Date = new Date(),
    sessionDurationMinutes?: number,
    options?: SessionOptions
  ): Promise<NewSession> {
    this.debugLog(`Starting review session for deck group: ${deckGroup.name}`);
    this.sessionOptions = options ?? null;
    this.sessionScope = { group: deckGroup };
    // Profiles may have changed since the last session.
    this.deckCache.clear();

    const members = await this.groupMembers(deckGroup);
    const limits = await this.groupLimits(members);
    const rows: { deckId: string; newCount: number; dueCount: number }[] = [];
    for (const { deckId } of members) {
      rows.push({
        deckId,
        dueCount: this.wantsDue() && !this.splitCaps() ? await this.countDue(now, [deckId], undefined, sessionDurationMinutes) : 0,
        newCount: this.wantsNew() ? await this.getNewCardCount(deckId) : 0,
      });
    }
    let reviewGoal = 0;
    let newGoal = 0;
    const byPool = new Map<string, { due: number; fresh: number }>();
    for (const row of rows) {
      const key = limits.poolOf.get(row.deckId) ?? row.deckId;
      const sum = byPool.get(key) ?? { due: 0, fresh: 0 };
      sum.due += row.dueCount;
      sum.fresh += row.newCount;
      byPool.set(key, sum);
    }
    for (const [key, sum] of byPool) {
      const pool = limits.pools.get(key);
      reviewGoal += this.reviewCaps() ? sum.due : Math.min(sum.due, pool?.reviewLeft ?? Infinity);
      newGoal += options?.newCards !== undefined ? sum.fresh : Math.min(sum.fresh, pool?.newLeft ?? Infinity);
    }
    if (this.splitCaps() && this.wantsDue()) {
      reviewGoal = await this.countDueForSession(now, members.map((member) => member.deckId), sessionDurationMinutes);
    }
    if (options?.reviews !== undefined) reviewGoal = Math.min(reviewGoal, options.reviews);
    this.givenBefore = options?.decks === "together" ? await this.newCardsSince(members.map((member) => member.deckId), options.since) : new Map();
    if (options?.newCards !== undefined) newGoal = Math.min(newGoal, options.newCards);

    // Clamp the combined total (new + review) by the global daily cap.
    const finalGoalTotal = Math.max(
      1,
      Math.min(reviewGoal + newGoal, this.sessionCaps() ? Infinity : await this.globalDailyRemaining())
    );

    const sessionId = await this.db.createReviewSession({
      deckId: deckGroup.deckIds[0],
      startedAt: now.toISOString(),
      endedAt: null,
      goalTotal: finalGoalTotal,
      doneUnique: 0,
    });

    this.debugLog(
      `Review session created for deck group: ${sessionId}, goal: ${finalGoalTotal}`
    );
    return {
      sessionId: sessionId,
      deckFilePath: '',
    };
  }

  async getNextForDeckGroup(
    now: Date,
    deckGroup: DeckGroup,
    options: { allowNew?: boolean } = {}
  ): Promise<Flashcard | null> {
    const { allowNew = true } = options;

    // Global daily cap (new + review combined) — gates both branches.
    const globalRemaining = this.sessionCaps() ? Infinity : await this.globalDailyRemaining();
    const nextReview = async (only?: readonly ReviewKind[]): Promise<Flashcard | null> => {
      if (!this.wantsDue() || !(globalRemaining > 0)) return null;
      return await this.getNextDueCard(now, await this.getDeckIdsWithReviewQuota(deckGroup), deckGroup.profile.reviewOrder, only);
    };
    const newFirst = this.newBefore("late");

    const dueCard = await nextReview(newFirst ? ["due"] : undefined);
    if (dueCard) return dueCard;

    if (
      allowNew &&
      this.wantsNew() &&
      globalRemaining > 0 &&
      (await this.hasNewCardQuotaForDeckGroup(deckGroup))
    ) {
      const newCard = await this.getNextNewCardForDeckGroup(deckGroup);
      if (newCard) return newCard;
    }

    const lateCard = newFirst ? await nextReview(["late"]) : null;
    return lateCard ?? (await this.getAgainCardInSession(now));
  }

  /**
   * The group's decks with the profile whose daily limits each follows there: the group's,
   * unless each deck keeps its own. Exam decks are left out; they are tested, not reviewed.
   */
  private async groupMembers(deckGroup: DeckGroup): Promise<GroupMember[]> {
    const members: GroupMember[] = [];
    for (const deckId of deckGroup.deckIds) {
      const own = (await this.getCachedDeck(deckId))?.profile;
      if (!own || own.examEnabled) continue;
      const profile = deckGroup.deckLimits ? own : deckGroup.profile;
      if (profile.examEnabled) continue;
      members.push({ deckId, profile });
    }
    return members;
  }

  /** What each member may still take today; decks on a profile that counts for the whole group share one allowance. */
  private async groupLimits(members: readonly GroupMember[]): Promise<LimitPools> {
    const limited = members.some(
      ({ profile }) => profile.hasNewCardsLimitEnabled || profile.hasReviewCardsLimitEnabled
    );
    const studied = new Map<string, StudiedToday>();
    if (limited) {
      for (const row of await this.db.getDailyReviewCountsBatch(this.settings.review.nextDayStartsAt)) {
        studied.set(row.deckId, { newCount: row.newCount, reviewCount: row.reviewCount });
      }
    }
    return buildLimitPools(members, studied);
  }

  private async getDeckIdsWithNewQuota(deckGroup: DeckGroup): Promise<string[]> {
    const members = await this.groupMembers(deckGroup);
    if (this.sessionOptions?.newCards !== undefined) {
      return (await this.sessionLeft("new")) > 0 ? members.map((member) => member.deckId) : [];
    }
    const limits = await this.groupLimits(members);
    return members
      .filter(({ deckId }) => (limits.pools.get(limits.poolOf.get(deckId) ?? "")?.newLeft ?? Infinity) > 0)
      .map((member) => member.deckId);
  }

  private async getDeckIdsWithReviewQuota(deckGroup: DeckGroup): Promise<string[]> {
    const members = await this.groupMembers(deckGroup);
    if (this.reviewCaps()) {
      return (await this.sessionLeft("review")) > 0 ? members.map((member) => member.deckId) : [];
    }
    const limits = await this.groupLimits(members);
    return members
      .filter(({ deckId }) => (limits.pools.get(limits.poolOf.get(deckId) ?? "")?.reviewLeft ?? Infinity) > 0)
      .map((member) => member.deckId);
  }

  /** Reviews still due here once a session with options of its own is through; 0 for any other session. */
  async dueAfterSession(target: DeckOrGroup, now: Date = new Date()): Promise<number> {
    if (!this.sessionOptions || isCustomDeck(target)) return 0;
    const deckIds = isDeckGroup(target) ? (await this.groupMembers(target)).map((member) => member.deckId) : [target.id];
    return deckIds.length > 0 ? await this.getDueCardCountForDeckGroup(now, deckIds, 0) : 0;
  }

  private async getDueCardCountForDeckGroup(
    now: Date,
    deckIds: string[],
    sessionDurationMinutes = 25
  ): Promise<number> {
    const sessionEndTime = new Date(
      now.getTime() + sessionDurationMinutes * 60 * 1000
    );
    const placeholders = deckIds.map(() => '?').join(',');
    const query = `
      SELECT COUNT(*) as count FROM flashcards
      WHERE deck_id IN (${placeholders})
        AND due_date <= ?
        AND state = 'review'
        AND suspended_at IS NULL
        AND ${NOT_ARCHIVED}
        AND (buried_until IS NULL OR buried_until <= ?)
    `;
    const results = await this.db.querySql<{ count: number }>(
      query,
      [...deckIds, sessionEndTime.toISOString(), now.toISOString()],
      { asObject: true }
    );
    return results[0]?.count || 0;
  }

  private async getNewCardCountForDeckGroup(deckIds: string[]): Promise<number> {
    const now = new Date().toISOString();
    const placeholders = deckIds.map(() => '?').join(',');
    const query = `
      SELECT COUNT(*) as count FROM flashcards
      WHERE deck_id IN (${placeholders}) AND state = 'new'
        AND suspended_at IS NULL
        AND ${NOT_ARCHIVED}
        AND (buried_until IS NULL OR buried_until <= ?)
    `;
    const results = await this.db.querySql<{ count: number }>(
      query,
      [...deckIds, now],
      { asObject: true }
    );
    return results[0]?.count || 0;
  }

  private async getNextNewCardForDeckGroup(
    deckGroup: DeckGroup
  ): Promise<Flashcard | null> {
    const eligibleDeckIds = await this.getDeckIdsWithNewQuota(deckGroup);
    if (eligibleDeckIds.length === 0) return null;
    const { decks, newOrder } = this.sessionOptions ?? {};
    if (decks !== undefined) {
      const deck = await this.nextNewDeck(eligibleDeckIds, decks === "together");
      return deck && (await this.getNextNewCard(deck));
    }

    const now = new Date().toISOString();
    const placeholders = eligibleDeckIds.map(() => '?').join(',');
    const order = newCardOrderBy(newOrder ?? parseNewCardOrder(deckGroup.profile.newCardOrder), eligibleDeckIds);
    const query = `
      SELECT * FROM flashcards
      WHERE deck_id IN (${placeholders}) AND state = 'new'
        AND suspended_at IS NULL
        AND ${NOT_ARCHIVED}
        AND (buried_until IS NULL OR buried_until <= ?)
      ${order.sql} LIMIT 1
    `;
    const results = await this.db.querySql(query, [...eligibleDeckIds, now, ...order.params]);
    return results.length > 0 ? this.rowToFlashcard(results[0]) : null;
  }

  /** The deck the session takes its next new card from. */
  private async nextNewDeck(deckIds: readonly string[], together: boolean): Promise<DeckWithProfile | null> {
    const rows = await this.db.querySql<{ deck_id: string; n: number }>(
      `SELECT deck_id, COUNT(*) AS n FROM flashcards
       WHERE deck_id IN (${deckIds.map(() => "?").join(",")}) AND state = 'new' AND suspended_at IS NULL
         AND ${NOT_ARCHIVED} AND (buried_until IS NULL OR buried_until <= ?)
       GROUP BY deck_id`,
      [...deckIds, new Date().toISOString()],
      { asObject: true }
    );
    const open = new Map(rows.map((row) => [row.deck_id, row.n]));
    const learned = together ? await this.newCardsOf("session_id = ?", this.currentSessionId ?? "") : new Map<string, number>();
    const next = nextDeck(
      deckIds.map((id) => {
        const given = (this.givenBefore.get(id) ?? 0) + (learned.get(id) ?? 0);
        return { given, unseen: given + (open.get(id) ?? 0) };
      }),
      together
    );
    return next === null ? null : await this.getCachedDeck(deckIds[next]);
  }

  private async newCardsSince(deckIds: readonly string[], since: string | undefined): Promise<Map<string, number>> {
    if (since === undefined || deckIds.length === 0) return new Map();
    return await this.newCardsOf("reviewed_at >= ?", since);
  }

  /** New cards first seen in the logs `where` picks, by deck. */
  private async newCardsOf(where: "session_id = ?" | "reviewed_at >= ?", value: string): Promise<Map<string, number>> {
    const rows = await this.db.querySql<{ deck_id: string; n: number }>(
      `SELECT f.deck_id AS deck_id, COUNT(DISTINCT rl.flashcard_id) AS n
       FROM review_logs rl JOIN flashcards f ON f.id = rl.flashcard_id
       WHERE rl.${where} AND rl.old_state = 'new' GROUP BY f.deck_id`,
      [value],
      { asObject: true }
    );
    return new Map(rows.map((row) => [row.deck_id, row.n]));
  }

  private async hasNewCardQuotaForDeckGroup(deckGroup: DeckGroup): Promise<boolean> {
    const eligible = await this.getDeckIdsWithNewQuota(deckGroup);
    return eligible.length > 0;
  }

  /**
   * Override FSRS-calculated interval/dueDate with learning or relearning step intervals.
   * FSRS stability/difficulty are preserved — only interval and dueDate change.
   *
   * New cards + Again: learningSteps[0] overrides interval
   * Review cards + Again: relearningSteps[0] overrides interval
   * All other combinations: pure FSRS (no override)
   */
  private applyStepOverride(
    originalCard: Flashcard,
    rating: RatingLabel,
    deck: DeckWithProfile,
    fsrsResult: Flashcard,
    now: Date
  ): Flashcard {
    let stepInterval: number | null = null;

    if (originalCard.state === "new" && rating === "again") {
      const learningSteps = parseSteps(deck.profile.learningSteps);
      if (learningSteps.length > 0) {
        stepInterval = learningSteps[0];
      }
    } else if (originalCard.state === "review" && rating === "again") {
      const relearningSteps = parseSteps(deck.profile.relearningSteps);
      if (relearningSteps.length > 0) {
        stepInterval = relearningSteps[0];
      }
    }

    if (stepInterval === null) {
      return fsrsResult;
    }

    const dueDate = this.calculateDueDateForInterval(stepInterval, now);
    return {
      ...fsrsResult,
      interval: stepInterval,
      dueDate,
    };
  }

  private calculateDueDateForInterval(intervalMinutes: number, now: Date): string {
    return this.fsrs.dueAfter(now, intervalMinutes).toISOString();
  }

  // CRAM (DRILL) METHODS
  // Cram drills every card "from scratch" until it graduates to a >= 1 day
  // interval. It reuses the pure FSRS path but persists a private per-card
  // state in cram_cards — it never writes review_logs, never mutates flashcards,
  // and never emits sync ops (cross-device convergence is merge-before-save).

  private cramDeckKeyAndKind(
    deckOrGroup: DeckOrGroup,
    only?: readonly string[]
  ): {
    deckKey: string;
    deckKind: "file" | "group" | "custom";
  } {
    const base = isDeckGroup(deckOrGroup)
      ? { deckKey: deckOrGroup.tag, deckKind: "group" as const }
      : isCustomDeck(deckOrGroup)
        ? { deckKey: deckOrGroup.id, deckKind: "custom" as const }
        : { deckKey: deckOrGroup.id, deckKind: "file" as const };
    if (!only || only.length === 0) return base;
    // A run narrowed to some cards is its own session, keyed by the cards asked
    // for, so it neither resumes nor is resumed by a whole-deck run.
    const ids = [...new Set(only)].sort().join(",");
    return { ...base, deckKey: `${base.deckKey}|only:${generateContentHash(ids)}` };
  }

  private cramCardId(sessionId: string, flashcardId: string): string {
    return `${sessionId}:${flashcardId}`;
  }

  private isSameStudyDay(startedAtIso: string, now: Date): boolean {
    const nextDayStartsAt = this.settings.review.nextDayStartsAt;
    return (
      this.getStudyDayStart(new Date(startedAtIso), nextDayStartsAt) ===
      this.getStudyDayStart(now, nextDayStartsAt)
    );
  }

  /**
   * Whether a cram session for this deck can be resumed right now: an unfinished
   * session from the same study day that still has cards to graduate. Drives the
   * "Resume cram" vs "Cram" menu label; matches startCramSession's resume gate.
   */
  async hasResumableCram(
    deckOrGroup: DeckOrGroup,
    now: Date = new Date(),
    only?: readonly string[]
  ): Promise<boolean> {
    const { deckKey } = this.cramDeckKeyAndKind(deckOrGroup, only);
    const existing = await this.db.getActiveCramSessionForDeck(deckKey);
    if (!existing) return false;
    if (!this.isSameStudyDay(existing.startedAt, now)) return false;
    return (await this.db.countRemainingCramCards(existing.id)) > 0;
  }

  /**
   * Start (or resume) a cram session over the given cards. If an unfinished
   * session with cards still to graduate already exists for this deck, it is
   * resumed; otherwise a fresh session is seeded with every card reset to a
   * "new" learning state. Pass `only` when `cards` is a chosen subset, so the
   * run resumes as that subset rather than as the whole deck.
   */
  async startCramSession(
    deckOrGroup: DeckOrGroup,
    cards: Flashcard[],
    now: Date = new Date(),
    only?: readonly string[]
  ): Promise<NewSession> {
    this.cramUndoStack = [];
    const { deckKey, deckKind } = this.cramDeckKeyAndKind(deckOrGroup, only);
    // Exam decks are tested, not crammed; a chosen subset (an exam's misses) still is.
    if (!only || only.length === 0) cards = await this.withoutExamCards(cards);
    cards = await this.withoutArchivedCards(cards);

    const existing = await this.db.getActiveCramSessionForDeck(deckKey);
    if (existing) {
      const remaining = await this.db.countRemainingCramCards(existing.id);
      if (remaining > 0 && this.isSameStudyDay(existing.startedAt, now)) {
        this.debugLog(`Resuming cram session ${existing.id} (${remaining} left)`);
        return { sessionId: existing.id, deckFilePath: "" };
      }
      // Stale (previous study day) or fully graduated — retire before starting fresh.
      await this.db.endCramSession(existing.id);
    }

    const sessionId = await this.db.createCramSession({
      deckKey,
      deckKind,
      startedAt: now.toISOString(),
      endedAt: null,
      goalTotal: cards.length,
      graduatedCount: 0,
    });

    const nowIso = now.toISOString();
    await this.db.batchCreateCramCards(
      cards.map((card) => ({
        id: this.cramCardId(sessionId, card.id),
        sessionId,
        flashcardId: card.id,
        tempState: "new",
        tempStability: 0,
        tempDifficulty: 5.0,
        tempInterval: 0,
        tempDueAt: nowIso,
        reps: 0,
        graduatedAt: null,
      }))
    );

    this.debugLog(`Cram session created: ${sessionId}, goal: ${cards.length}`);
    return { sessionId, deckFilePath: "" };
  }

  /**
   * Get the next card to drill in a cram session (earliest non-graduated by
   * in-session due time), or null when every card has graduated. Cram entries
   * whose real flashcard was deleted are graduated out and skipped.
   */
  async getNextCramCard(sessionId: string): Promise<Flashcard | null> {
    for (;;) {
      const cramCard = await this.db.getNextDueCramCard(sessionId);
      if (!cramCard) return null;

      const flashcard = await this.db.getFlashcardById(cramCard.flashcardId);
      if (flashcard) return flashcard;

      // Underlying card is gone — retire this entry and try the next.
      const session = await this.db.getCramSessionById(sessionId);
      await this.db.graduateCramCard(
        cramCard.id,
        new Date().toISOString(),
        cramCard.reps
      );
      if (session) {
        await this.db.updateCramSessionProgress(
          sessionId,
          session.graduatedCount + 1
        );
      }
    }
  }

  /**
   * Apply a cram rating ('again' | 'good') to a card. Advances the card's
   * private cram state via pure FSRS; graduates it (out of the queue) once the
   * computed interval reaches >= 1 day. Never touches the real card or logs.
   */
  async rateCram(
    sessionId: string,
    flashcardId: string,
    rating: CramRating,
    now: Date = new Date()
  ): Promise<CramRateResult> {
    const id = this.cramCardId(sessionId, flashcardId);
    const cramCard = await this.db.getCramCardById(id);
    if (!cramCard) {
      throw new Error(`Cram card not found: ${id}`);
    }

    const realCard = await this.db.getFlashcardById(flashcardId);
    const session = await this.db.getCramSessionById(sessionId);
    const newReps = cramCard.reps + 1;

    // Card deleted mid-session: graduate it out and report done.
    if (!realCard) {
      this.cramUndoStack.push({ sessionId, before: cramCard });
      await this.db.graduateCramCard(id, now.toISOString(), newReps);
      if (session) {
        await this.db.updateCramSessionProgress(
          sessionId,
          session.graduatedCount + 1
        );
      }
      return { graduated: true, interval: CRAM_GRADUATION_MINUTES };
    }

    const deck = await this.getCachedDeck(realCard.deckId);
    if (!deck) {
      throw new Error(`Deck not found for cram card: ${realCard.deckId}`);
    }
    await this.updateFSRSForDeck(deck);

    // A previous-study-day lastReviewed keeps cram on FSRS's spaced path. A calendar day back,
    // not 24h (which stays in a 25-hour day), and before today's start if the clocks skipped it.
    const todayStart = studyDayStart(now, this.settings.review.nextDayStartsAt ?? 4);
    const dayBack = addCalendarDays(now, -1);
    const spacedLastReviewed = (
      dayBack < todayStart ? dayBack : new Date(todayStart.getTime() - 1)
    ).toISOString();
    const synthetic: Flashcard = {
      ...realCard,
      state: cramCard.tempState,
      stability: cramCard.tempStability,
      difficulty: cramCard.tempDifficulty,
      interval: cramCard.tempInterval,
      dueDate: cramCard.tempDueAt,
      repetitions: cramCard.reps,
      lapses: 0,
      lastReviewed: spacedLastReviewed,
    };

    const next = this.applyStepOverride(
      synthetic,
      rating,
      deck,
      this.fsrs.updateCard(synthetic, rating, now),
      now
    );

    this.cramUndoStack.push({ sessionId, before: cramCard });
    if (next.interval >= CRAM_GRADUATION_MINUTES) {
      await this.db.graduateCramCard(id, now.toISOString(), newReps);
      if (session) {
        await this.db.updateCramSessionProgress(
          sessionId,
          session.graduatedCount + 1
        );
      }
      return { graduated: true, interval: next.interval };
    }

    await this.db.updateCramCard(id, {
      tempState: next.state,
      tempStability: next.stability,
      tempDifficulty: next.difficulty,
      tempInterval: next.interval,
      tempDueAt: this.calculateDueDateForInterval(next.interval, now),
      reps: newReps,
    });
    return { graduated: false, interval: next.interval };
  }

  /** The cards drilled with `card`: its line-mates still in the cram run, when its profile groups clozes by line. */
  async getCramClozeStep(sessionId: string, card: Flashcard): Promise<ClozeStep> {
    const grouped = await this.groupsClozesByLine(card);
    const activeOrders = clozeActiveOrders(card, grouped);
    if (activeOrders.length < 2) return { cards: [card], activeOrders };
    const rows = await this.db.querySql<unknown[]>(
      `SELECT f.* FROM flashcards f
       JOIN cram_cards c ON c.flashcard_id = f.id
       WHERE c.session_id = ? AND c.graduated_at IS NULL
         AND f.id != ? AND f.deck_id = ? AND f.front = ? AND f.back = ? AND f.type = 'cloze'
       ORDER BY f.cloze_order ASC`,
      [sessionId, card.id, card.deckId, card.front, card.back]
    );
    const mates = rows
      .map((row) => this.rowToFlashcard(row))
      .filter((mate) => mate.clozeOrder !== null && activeOrders.includes(mate.clozeOrder));
    return { cards: [card, ...mates], activeOrders };
  }

  /** One cram rating for cards shown together; one undo takes them all back. Returns the first card's result. */
  async rateCramGroup(
    sessionId: string,
    flashcardIds: readonly string[],
    rating: CramRating,
    now: Date = new Date()
  ): Promise<CramRateResult> {
    const start = this.cramUndoStack.length;
    const results: CramRateResult[] = [];
    for (const id of flashcardIds) results.push(await this.rateCram(sessionId, id, rating, now));
    if (flashcardIds.length > 1) {
      const group = ++this.cramGroupSeq;
      for (let i = start; i < this.cramUndoStack.length; i++) this.cramUndoStack[i].group = group;
    }
    return results[0] ?? { graduated: true, interval: CRAM_GRADUATION_MINUTES };
  }

  hasUndoableCram(sessionId: string): boolean {
    return this.cramUndoStack.some((entry) => entry.sessionId === sessionId);
  }

  /**
   * Take back the session's latest cram rating: the cram row and graduated count
   * return to how they were. Returns the card to show again, or null.
   */
  async undoLastCramRating(sessionId: string): Promise<Flashcard | null> {
    return (await this.undoLastCramGroup(sessionId))[0] ?? null;
  }

  /** Take back the session's latest cram rating with every card it covered; returns those cards, in rating order. */
  async undoLastCramGroup(sessionId: string): Promise<Flashcard[]> {
    const index = this.cramUndoStack.map((entry) => entry.sessionId).lastIndexOf(sessionId);
    if (index === -1) return [];
    const { group } = this.cramUndoStack[index];
    const entries =
      group === undefined
        ? this.cramUndoStack.splice(index, 1)
        : this.cramUndoStack.filter((entry) => entry.group === group);
    if (group !== undefined) this.cramUndoStack = this.cramUndoStack.filter((entry) => entry.group !== group);
    const restored: (Flashcard | null)[] = [];
    for (const entry of [...entries].reverse()) restored.unshift(await this.restoreCramEntry(sessionId, entry));
    return restored.filter((card): card is Flashcard => card !== null);
  }

  private async restoreCramEntry(sessionId: string, { before }: CramUndoEntry): Promise<Flashcard | null> {
    const flashcard = await this.db.getFlashcardById(before.flashcardId);
    if (!flashcard) return null;

    // Decrement rather than restore an absolute count, so retirements made since stay counted.
    const current = await this.db.getCramCardById(before.id);
    if (before.graduatedAt === null && current?.graduatedAt) {
      const session = await this.db.getCramSessionById(sessionId);
      if (session) {
        await this.db.updateCramSessionProgress(
          sessionId,
          Math.max(0, session.graduatedCount - 1)
        );
      }
    }
    await this.db.restoreCramCard(before);
    return flashcard;
  }

  private async withoutArchivedCards(cards: Flashcard[]): Promise<Flashcard[]> {
    const rows = await this.db.querySql<{ deck_id: string }>(ARCHIVED_DECK_IDS, [], { asObject: true });
    if (rows.length === 0) return cards;
    const archived = new Set(rows.map((row) => row.deck_id));
    return cards.filter((card) => !archived.has(card.deckId));
  }

  private async withoutExamCards(cards: Flashcard[]): Promise<Flashcard[]> {
    const exam = new Map<string, boolean>();
    for (const deckId of new Set(cards.map((card) => card.deckId))) {
      exam.set(deckId, (await this.db.getDeckWithProfile(deckId))?.profile.examEnabled === true);
    }
    return cards.filter((card) => !exam.get(card.deckId));
  }

  /** Learned, still learning and not yet seen, for a cram run's progress. */
  async getCramBreakdown(sessionId: string): Promise<CramBreakdown> {
    const rows = await this.db.querySql<{ learned: number; learning: number; unseen: number }>(
      `SELECT SUM(CASE WHEN graduated_at IS NOT NULL THEN 1 ELSE 0 END) AS learned,
         SUM(CASE WHEN graduated_at IS NULL AND reps > 0 THEN 1 ELSE 0 END) AS learning,
         SUM(CASE WHEN graduated_at IS NULL AND reps = 0 THEN 1 ELSE 0 END) AS unseen
       FROM cram_cards WHERE session_id = ?`,
      [sessionId],
      { asObject: true }
    );
    return { learned: rows[0]?.learned ?? 0, learning: rows[0]?.learning ?? 0, unseen: rows[0]?.unseen ?? 0 };
  }

  async getCramProgress(sessionId: string): Promise<CramProgress | null> {
    const session = await this.db.getCramSessionById(sessionId);
    if (!session) return null;

    const progress =
      session.goalTotal > 0
        ? Math.min(100, (session.graduatedCount / session.goalTotal) * 100)
        : 0;

    return {
      graduated: session.graduatedCount,
      goalTotal: session.goalTotal,
      progress,
    };
  }

  async endCramSession(sessionId: string): Promise<void> {
    await this.db.endCramSession(sessionId);
  }

  // CUSTOM DECK REVIEW METHODS

  async startReviewSessionForCustomDeck(
    customDeck: CustomDeckGroup,
    now: Date = new Date(),
  ): Promise<NewSession> {
    this.sessionOptions = null;
    this.sessionScope = { custom: customDeck };
    this.debugLog(`Starting review session for custom deck: ${customDeck.name}`);

    const dueCount = await this.db.countDueCardsCustomDeck(customDeck.id);
    const newCount = await this.db.countNewCardsCustomDeck(customDeck.id);
    // Custom decks have no per-deck limits; only the global daily cap applies to
    // the combined new + review total.
    const goalTotal = Math.max(
      1,
      Math.min(dueCount + newCount, await this.globalDailyRemaining())
    );

    const sessionId = await this.db.createReviewSession({
      deckId: customDeck.id,
      startedAt: now.toISOString(),
      endedAt: null,
      goalTotal,
      doneUnique: 0,
    });

    this.setCurrentSession(sessionId);
    this.debugLog(
      `Review session created for custom deck: ${sessionId}, goal: ${goalTotal}`
    );
    return {
      sessionId,
      deckFilePath: '',
    };
  }

  async getNextForCustomDeck(
    now: Date,
    customDeck: CustomDeckGroup,
    options: { allowNew?: boolean } = {}
  ): Promise<Flashcard | null> {
    const { allowNew = true } = options;

    // Global daily cap (new + review combined) — gates both branches.
    const globalRemaining = await this.globalDailyRemaining();

    if (globalRemaining > 0) {
      const dueCards = await this.db.getDueCardsForCustomDeck(customDeck.id);
      if (dueCards.length > 0) {
        return dueCards[0];
      }
    }

    if (allowNew && globalRemaining > 0) {
      const newCards = await this.db.getNewCardsForCustomDeck(customDeck.id);
      if (newCards.length > 0) {
        return newCards[0];
      }
    }

    return await this.getAgainCardInSession(now);
  }

}
