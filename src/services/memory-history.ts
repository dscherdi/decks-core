import type { IDatabaseService } from "../database/DatabaseService.interface";
import { memoryReviewsOf, SQL_QUERIES } from "../database/schemas";
import type { MemoryReview } from "../algorithm/fsrs7-memory";
import type { CardScope } from "./statistics-scope";

/** A `review_logs` row as memory replay reads it. */
export interface MemoryReviewRow {
  flashcard_id: string;
  rating: number;
  reviewed_at: string;
  last_reviewed_at: string | null;
  old_state: string;
  old_stability: number | null;
  old_difficulty: number | null;
  seed: number;
  new_stability: number | null;
  new_difficulty: number | null;
}

function epochOf(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function memoryReviewOf(row: MemoryReviewRow): MemoryReview {
  return {
    rating: Number(row.rating),
    reviewedAt: epochOf(row.reviewed_at) ?? Number.NaN,
    lastReviewedAt: epochOf(row.last_reviewed_at),
    oldState: row.old_state === "new" ? "new" : "review",
    oldStability: Number(row.old_stability ?? 0),
    oldDifficulty: Number(row.old_difficulty ?? 5),
    seed: Number(row.seed) === 1,
    newStability: Number(row.new_stability ?? 0),
    newDifficulty: Number(row.new_difficulty ?? 5),
  };
}

/** One card's review history, oldest first. */
export async function cardMemoryReviews(db: Pick<IDatabaseService, "querySql">, cardId: string): Promise<MemoryReview[]> {
  const rows = await db.querySql<MemoryReviewRow>(SQL_QUERIES.GET_CARD_MEMORY_REVIEWS, [cardId], { asObject: true });
  return rows.map(memoryReviewOf);
}

/** Every card's review history, oldest first, by card id. */
export async function allMemoryReviews(db: Pick<IDatabaseService, "querySql">): Promise<Map<string, MemoryReview[]>> {
  return historiesOf(await db.querySql<MemoryReviewRow>(SQL_QUERIES.GET_ALL_MEMORY_REVIEWS, [], { asObject: true }));
}

/** The same for a scope's cards. */
export async function scopeMemoryReviews(
  db: Pick<IDatabaseService, "querySql">,
  scope: Pick<CardScope, "cards" | "params">
): Promise<Map<string, MemoryReview[]>> {
  return historiesOf(await db.querySql<MemoryReviewRow>(memoryReviewsOf(scope.cards), scope.params, { asObject: true }));
}

function historiesOf(rows: readonly MemoryReviewRow[]): Map<string, MemoryReview[]> {
  const byCard = new Map<string, MemoryReview[]>();
  for (const row of rows) {
    const reviews = byCard.get(row.flashcard_id);
    if (reviews) reviews.push(memoryReviewOf(row));
    else byCard.set(row.flashcard_id, [memoryReviewOf(row)]);
  }
  return byCard;
}
