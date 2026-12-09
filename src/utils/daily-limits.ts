import type { DeckProfile } from "../database/types";

export type DailyLimitProfile = Pick<
  DeckProfile,
  "hasNewCardsLimitEnabled" | "newCardsPerDay" | "hasReviewCardsLimitEnabled" | "reviewCardsPerDay"
>;

export interface DayCounts {
  newCount: number;
  dueCount: number;
}

export interface StudiedToday {
  newCount: number;
  reviewCount: number;
}

/** A deck's new and due cards within its profile's daily limits, after what it studied today. */
export function applyDeckDailyLimits(raw: DayCounts, profile: DailyLimitProfile, studied: StudiedToday): DayCounts {
  let newCount = raw.newCount;
  let dueCount = raw.dueCount;
  if (profile.hasNewCardsLimitEnabled && profile.newCardsPerDay >= 0) {
    newCount = Math.min(raw.newCount, Math.max(0, profile.newCardsPerDay - studied.newCount));
  }
  if (profile.hasReviewCardsLimitEnabled && profile.reviewCardsPerDay >= 0) {
    dueCount = Math.min(raw.dueCount, Math.max(0, profile.reviewCardsPerDay - studied.reviewCount));
  }
  return { newCount, dueCount };
}

/** Per-deck stat rows with each deck's daily limits applied; a deck with no known profile keeps its counts. */
export function limitDeckStatRows<T extends DayCounts & { deckId: string }>(
  rows: readonly T[],
  decks: readonly { id: string; profile: DailyLimitProfile }[],
  studied: readonly (StudiedToday & { deckId: string })[]
): T[] {
  const profiles = new Map(decks.map((deck) => [deck.id, deck.profile]));
  const today = new Map(studied.map((row) => [row.deckId, row]));
  return rows.map((row) => {
    const profile = profiles.get(row.deckId);
    if (!profile) return row;
    return { ...row, ...applyDeckDailyLimits(row, profile, today.get(row.deckId) ?? { newCount: 0, reviewCount: 0 }) };
  });
}

/** A deck's daily new-card limit; Infinity without one. A limit only caps the pace, it is never a plan of its own. */
export function newCardLimit(profile: DailyLimitProfile): number {
  return profile.hasNewCardsLimitEnabled && profile.newCardsPerDay >= 0 ? profile.newCardsPerDay : Infinity;
}

/** A deck's new cards left after today's offer, its daily limits, and the new cards it took on per day lately. */
export interface NewCardPlan {
  remaining: number;
  profile: DailyLimitProfile;
  pace: number;
}

/** New cards planned on each of `days` days after today: a deck's recent pace, never above its daily new-card limit. */
export function planNewCards(decks: readonly NewCardPlan[], days: number): number[] {
  const out = new Array<number>(Math.max(0, days)).fill(0);
  for (const deck of decks) {
    const perDay = Math.min(deck.pace, newCardLimit(deck.profile));
    if (!(perDay > 0) || !(deck.remaining > 0)) continue;
    // A fractional pace adds up over the days rather than rounding away each day.
    let taken = 0;
    for (let day = 0; day < out.length && taken < deck.remaining; day++) {
      const by = Math.min(deck.remaining, Math.floor(perDay * (day + 1) + 1e-9));
      out[day] += by - taken;
      taken = by;
    }
  }
  return out;
}
