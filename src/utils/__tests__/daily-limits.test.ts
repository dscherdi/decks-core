import {
  applyDeckDailyLimits,
  buildLimitPools,
  limitDeckStatRows,
  limitGroupCounts,
  type DailyLimitProfile,
  type StudiedToday,
} from "../daily-limits";

const open: DailyLimitProfile = {
  hasNewCardsLimitEnabled: false,
  newCardsPerDay: 20,
  hasReviewCardsLimitEnabled: false,
  reviewCardsPerDay: 100,
};
const limited: DailyLimitProfile = { ...open, hasNewCardsLimitEnabled: true, hasReviewCardsLimitEnabled: true, reviewCardsPerDay: 50 };

describe("daily limits", () => {
  it("offers what is left of each limit after today's studying", () => {
    expect(applyDeckDailyLimits({ newCount: 653, dueCount: 80 }, limited, { newCount: 5, reviewCount: 40 })).toEqual({
      newCount: 15,
      dueCount: 10,
    });
    expect(applyDeckDailyLimits({ newCount: 3, dueCount: 2 }, limited, { newCount: 0, reviewCount: 0 })).toEqual({
      newCount: 3,
      dueCount: 2,
    });
    expect(applyDeckDailyLimits({ newCount: 30, dueCount: 0 }, { ...limited, newCardsPerDay: 0 }, { newCount: 0, reviewCount: 0 }).newCount).toBe(0);
    expect(applyDeckDailyLimits({ newCount: 653, dueCount: 80 }, open, { newCount: 99, reviewCount: 99 })).toEqual({
      newCount: 653,
      dueCount: 80,
    });
  });

  it("limits each deck's row by its own profile, leaving a deck it does not know as it is", () => {
    const rows = [
      { deckId: "vocab", newCount: 2276, dueCount: 0, total: 2276 },
      { deckId: "notes", newCount: 4, dueCount: 1, total: 9 },
      { deckId: "unknown", newCount: 7, dueCount: 7, total: 14 },
    ];
    const decks = [
      { id: "vocab", profile: limited },
      { id: "notes", profile: open },
    ];
    expect(limitDeckStatRows(rows, decks, [{ deckId: "vocab", newCount: 12, reviewCount: 0 }])).toEqual([
      { deckId: "vocab", newCount: 8, dueCount: 0, total: 2276 },
      { deckId: "notes", newCount: 4, dueCount: 1, total: 9 },
      { deckId: "unknown", newCount: 7, dueCount: 7, total: 14 },
    ]);
  });
});

describe("group allowances", () => {
  const languages = { ...limited, id: "languages", newCardsPerDay: 20, reviewCardsPerDay: 200 };
  const shared = { ...languages, groupDailyLimits: true };
  const rows = ["a", "b", "c", "d"].map((deckId) => ({ deckId, newCount: 30, dueCount: 90 }));
  const none = new Map<string, StudiedToday>();

  it("gives each deck its own allowance unless the profile counts for the whole group", () => {
    const own = buildLimitPools(rows.map((row) => ({ deckId: row.deckId, profile: languages })), none);
    expect(limitGroupCounts(rows, own)).toEqual({ newCount: 80, dueCount: 360 });
    const pooled = buildLimitPools(rows.map((row) => ({ deckId: row.deckId, profile: shared })), none);
    expect(limitGroupCounts(rows, pooled)).toEqual({ newCount: 20, dueCount: 200 });
  });

  it("counts what any deck of the pool studied today", () => {
    const studied = new Map<string, StudiedToday>([
      ["a", { newCount: 12, reviewCount: 150 }],
      ["c", { newCount: 5, reviewCount: 10 }],
    ]);
    const limits = buildLimitPools(rows.map((row) => ({ deckId: row.deckId, profile: shared })), studied);
    expect(limits.pools.get("profile:languages")).toMatchObject({ newLeft: 3, reviewLeft: 40 });
    expect(limitGroupCounts(rows, limits)).toEqual({ newCount: 3, dueCount: 40 });
  });

  it("pools per profile, so other profiles and decks without one keep theirs", () => {
    const limits = buildLimitPools(
      [
        { deckId: "a", profile: shared },
        { deckId: "b", profile: shared },
        { deckId: "c", profile: { ...limited, id: "other" } },
        { deckId: "d", profile: null },
      ],
      none
    );
    expect(limits.pools.size).toBe(3);
    expect(limitGroupCounts(rows, limits)).toEqual({ newCount: 20 + 20 + 30, dueCount: 180 + 50 + 90 });
  });
});

