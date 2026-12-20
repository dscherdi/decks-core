import type { RatingLabel } from "../algorithm/fsrs";
import type { Flashcard } from "../database/types";
import type { IDatabaseService } from "../database/DatabaseService.interface";

/** One card's rating within a review or cram session. */
export interface SessionAnswer {
  card: Flashcard;
  rating: RatingLabel;
  wasNew: boolean;
}

export type SessionReportKind = "time-up" | "complete" | "cram";

export interface MissedCard {
  card: Flashcard;
  again: number;
}

export interface SessionReport {
  kind: SessionReportKind;
  cards: number;
  answers: number;
  newCards: number;
  reviewCards: number;
  ratings: Record<RatingLabel, number>;
  againAnswers: number;
  /** Share of answers that were not Again, 0–100. */
  accuracy: number;
  elapsedMs: number;
  /** Cards rated Again at least once, most Agains first. */
  missed: MissedCard[];
}

/** Ratings are recorded per rated group, so undo removes exactly what it restored. */
export class SessionLog {
  private groups: SessionAnswer[][] = [];

  record(cards: readonly Flashcard[], rating: RatingLabel): void {
    this.groups.push(cards.map((card) => ({ card, rating, wasNew: card.state === "new" })));
  }

  undo(): void {
    this.groups.pop();
  }

  clear(): void {
    this.groups = [];
  }

  get size(): number {
    return this.groups.length;
  }

  answers(): SessionAnswer[] {
    return this.groups.flat();
  }

  /** Distinct cards in the order they were first rated. */
  cards(): Flashcard[] {
    const seen = new Map<string, Flashcard>();
    for (const answer of this.answers()) {
      if (!seen.has(answer.card.id)) seen.set(answer.card.id, answer.card);
    }
    return [...seen.values()];
  }
}

/** Cards whose latest rating in the session is Again: they come back before the session ends. */
export function latestAgainIds(answers: readonly Pick<SessionAnswer, "card" | "rating">[]): string[] {
  const last = new Map<string, SessionAnswer["rating"]>();
  for (const answer of answers) last.set(answer.card.id, answer.rating);
  return [...last].filter(([, rating]) => rating === "again").map(([id]) => id);
}

export function buildSessionReport(
  answers: readonly SessionAnswer[],
  kind: SessionReportKind,
  elapsedMs: number,
): SessionReport {
  const ratings: Record<RatingLabel, number> = { again: 0, hard: 0, good: 0, easy: 0 };
  const firstWasNew = new Map<string, boolean>();
  const missed = new Map<string, MissedCard>();

  for (const answer of answers) {
    ratings[answer.rating]++;
    if (!firstWasNew.has(answer.card.id)) firstWasNew.set(answer.card.id, answer.wasNew);
    if (answer.rating === "again") {
      const entry = missed.get(answer.card.id);
      if (entry) entry.again++;
      else missed.set(answer.card.id, { card: answer.card, again: 1 });
    }
  }

  const newCards = [...firstWasNew.values()].filter(Boolean).length;
  const total = answers.length;
  return {
    kind,
    cards: firstWasNew.size,
    answers: total,
    newCards,
    reviewCards: firstWasNew.size - newCards,
    ratings,
    againAnswers: ratings.again,
    accuracy: total > 0 ? Math.round(((total - ratings.again) / total) * 100) : 0,
    elapsedMs: Math.max(0, elapsedMs),
    // A stable sort keeps first-missed order among equal counts.
    missed: [...missed.values()].sort((a, b) => b.again - a.again),
  };
}

type ReportService = Pick<IDatabaseService, "querySql" | "getFlashcardById">;

interface LoggedAnswer {
  flashcard_id: string;
  rating_label: RatingLabel;
  old_state: string;
}

/** A finished review session's report and cards, rebuilt from its review logs; null when it rated nothing still on file. */
export async function loadSessionReport(
  service: ReportService,
  sessionId: string
): Promise<{ report: SessionReport; cards: Flashcard[] } | null> {
  const rows = await service.querySql<LoggedAnswer>(
    "SELECT flashcard_id, rating_label, old_state FROM review_logs WHERE session_id = ? ORDER BY reviewed_at, id",
    [sessionId],
    { asObject: true }
  );
  const cards = new Map<string, Flashcard | null>();
  const answers: SessionAnswer[] = [];
  for (const row of rows) {
    if (!cards.has(row.flashcard_id)) cards.set(row.flashcard_id, await service.getFlashcardById(row.flashcard_id));
    const card = cards.get(row.flashcard_id);
    if (card) answers.push({ card, rating: row.rating_label, wasNew: row.old_state === "new" });
  }
  if (answers.length === 0) return null;
  const [session] = await service.querySql<{ started_at: string; ended_at: string | null }>(
    "SELECT started_at, ended_at FROM review_sessions WHERE id = ?",
    [sessionId],
    { asObject: true }
  );
  const elapsed = session?.ended_at ? Date.parse(session.ended_at) - Date.parse(session.started_at) : 0;
  const report = buildSessionReport(answers, "complete", Number.isFinite(elapsed) ? elapsed : 0);
  return { report, cards: [...cards.values()].filter((card): card is Flashcard => card !== null) };
}
