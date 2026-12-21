import type { DeckProfile } from "../database/types";

export type DailyLimitProfile = Pick<
  DeckProfile,
  "hasNewCardsLimitEnabled" | "newCardsPerDay" | "hasReviewCardsLimitEnabled" | "reviewCardsPerDay"
> &
  Partial<Pick<DeckProfile, "examEnabled">>;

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
  // Exam decks are tested, not reviewed.
  if (profile.examEnabled) return { newCount: 0, dueCount: 0 };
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

/** A profile as a group's limits see it: decks on one with `groupDailyLimits` share an allowance. */
export type PooledLimitProfile = DailyLimitProfile & Partial<Pick<DeckProfile, "id" | "groupDailyLimits">>;

/** What is left today of one allowance, and the decks drawing on it. */
export interface LimitPool {
  deckIds: string[];
  newLeft: number;
  reviewLeft: number;
}

export interface LimitPools {
  /** Each deck's pool key. */
  poolOf: Map<string, string>;
  pools: Map<string, LimitPool>;
}

function poolKey(deckId: string, profile: PooledLimitProfile | null): string {
  return profile?.groupDailyLimits && profile.id ? `profile:${profile.id}` : `deck:${deckId}`;
}

/**
 * The daily allowances of a group's decks: one per deck, or one per profile for decks whose
 * limiting profile counts for the whole group. A deck without a profile has no limit.
 */
export function buildLimitPools(
  members: readonly { deckId: string; profile: PooledLimitProfile | null }[],
  studied: ReadonlyMap<string, StudiedToday>
): LimitPools {
  const poolOf = new Map<string, string>();
  const grouped = new Map<string, { profile: PooledLimitProfile | null; deckIds: string[] }>();
  for (const member of members) {
    const key = poolKey(member.deckId, member.profile);
    poolOf.set(member.deckId, key);
    const entry = grouped.get(key) ?? { profile: member.profile, deckIds: [] };
    entry.deckIds.push(member.deckId);
    grouped.set(key, entry);
  }
  const pools = new Map<string, LimitPool>();
  for (const [key, { profile, deckIds }] of grouped) {
    let newDone = 0;
    let reviewDone = 0;
    for (const deckId of deckIds) {
      newDone += studied.get(deckId)?.newCount ?? 0;
      reviewDone += studied.get(deckId)?.reviewCount ?? 0;
    }
    if (profile?.examEnabled) {
      pools.set(key, { deckIds, newLeft: 0, reviewLeft: 0 });
      continue;
    }
    const newLeft =
      profile?.hasNewCardsLimitEnabled && profile.newCardsPerDay >= 0 ? Math.max(0, profile.newCardsPerDay - newDone) : Infinity;
    const reviewLeft =
      profile?.hasReviewCardsLimitEnabled && profile.reviewCardsPerDay >= 0
        ? Math.max(0, profile.reviewCardsPerDay - reviewDone)
        : Infinity;
    pools.set(key, { deckIds, newLeft, reviewLeft });
  }
  return { poolOf, pools };
}

/** A group's new and due cards within its allowances: each pool offers at most what it has left. */
export function limitGroupCounts(rows: readonly (DayCounts & { deckId: string })[], limits: LimitPools): DayCounts {
  const raw = new Map<string, DayCounts>();
  for (const row of rows) {
    const key = limits.poolOf.get(row.deckId);
    if (!key) continue;
    const sum = raw.get(key) ?? { newCount: 0, dueCount: 0 };
    sum.newCount += row.newCount;
    sum.dueCount += row.dueCount;
    raw.set(key, sum);
  }
  let newCount = 0;
  let dueCount = 0;
  for (const [key, sum] of raw) {
    const pool = limits.pools.get(key);
    newCount += Math.min(sum.newCount, pool?.newLeft ?? Infinity);
    dueCount += Math.min(sum.dueCount, pool?.reviewLeft ?? Infinity);
  }
  return { newCount, dueCount };
}

/** A deck group as its review limits it: its decks follow the group's profile unless each keeps its own. */
export interface LimitedGroup {
  deckIds: readonly string[];
  /** Without one, each deck keeps its own limits. */
  profile?: PooledLimitProfile;
  deckLimits?: boolean;
}

/** A group's new and due cards today as its review serves them; exam decks are left out. */
export function groupDayCounts(
  group: LimitedGroup,
  raw: ReadonlyMap<string, DayCounts>,
  profiles: ReadonlyMap<string, PooledLimitProfile>,
  studied: ReadonlyMap<string, StudiedToday>
): DayCounts {
  const members: { deckId: string; profile: PooledLimitProfile }[] = [];
  for (const deckId of group.deckIds) {
    const own = profiles.get(deckId);
    if (!own || own.examEnabled) continue;
    const profile = group.deckLimits || !group.profile ? own : group.profile;
    if (profile.examEnabled) continue;
    members.push({ deckId, profile });
  }
  const rows = members.map(({ deckId }) => ({ deckId, ...(raw.get(deckId) ?? { newCount: 0, dueCount: 0 }) }));
  return limitGroupCounts(rows, buildLimitPools(members, studied));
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
