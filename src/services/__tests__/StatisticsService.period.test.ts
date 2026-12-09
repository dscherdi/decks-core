import type { IDatabaseService } from "../../database/DatabaseService.interface";
import { DEFAULT_SETTINGS } from "../../settings";
import { planNewCards, type DailyLimitProfile } from "../../utils/daily-limits";
import { knowledgePoints, StatisticsService } from "../StatisticsService";

const DAY = 24 * 60 * 60 * 1000;

describe("knowledge chart moments", () => {
  const end = new Date(2026, 11, 5, 12);

  it("steps daily over a month, weekly over a year, wider beyond", () => {
    expect(knowledgePoints(new Date(end.getTime() - 7 * DAY), end)).toHaveLength(8);
    expect(knowledgePoints(new Date(end.getTime() - 30 * DAY), end)).toHaveLength(31);
    const year = knowledgePoints(new Date(end.getTime() - 365 * DAY), end);
    expect(year.length).toBeGreaterThan(50);
    expect(year.length).toBeLessThanOrEqual(54);
    expect(knowledgePoints(new Date(end.getTime() - 5 * 365 * DAY), end).length).toBeLessThanOrEqual(62);
  });

  it("starts and ends on the period's own moments, in order", () => {
    const start = new Date(end.getTime() - 100 * DAY);
    const points = knowledgePoints(start, end);
    expect(points[0].getTime()).toBe(start.getTime());
    expect(points[points.length - 1].getTime()).toBe(end.getTime());
    for (let i = 1; i < points.length; i++) expect(points[i].getTime()).toBeGreaterThan(points[i - 1].getTime());
  });

  it("is one moment when the period is empty", () => {
    expect(knowledgePoints(end, end)).toEqual([end]);
  });
});

describe("new cards planned ahead", () => {
  const limited: DailyLimitProfile = {
    hasNewCardsLimitEnabled: true,
    newCardsPerDay: 10,
    hasReviewCardsLimitEnabled: false,
    reviewCardsPerDay: 100,
  };
  const open: DailyLimitProfile = { ...limited, hasNewCardsLimitEnabled: false };

  it("takes a deck at its recent pace, never above its limit, until its new cards run out", () => {
    expect(planNewCards([{ remaining: 25, profile: limited, pace: 3 }], 4)).toEqual([3, 3, 3, 3]);
    expect(planNewCards([{ remaining: 25, profile: limited, pace: 14 }], 4)).toEqual([10, 10, 5, 0]);
  });

  it("takes a deck without a limit at its recent pace, fractions adding up", () => {
    expect(planNewCards([{ remaining: 100, profile: open, pace: 2.5 }], 4)).toEqual([2, 3, 2, 3]);
  });

  it("adds the decks together and plans nothing without a pace", () => {
    expect(
      planNewCards(
        [
          { remaining: 5, profile: limited, pace: 0 },
          { remaining: 50, profile: open, pace: 0 },
          { remaining: 50, profile: open, pace: 1 },
        ],
        2
      )
    ).toEqual([1, 1]);
  });
});

describe("trouble cards", () => {
  function serviceWith(rows: { id: string; deck_id: string; front: string; back: string; lapses: number }[]) {
    const db = { querySql: async () => rows } as unknown as IDatabaseService;
    return new StatisticsService(db, DEFAULT_SETTINGS);
  }

  it("counts a note and its reverse card once, their lapses summed", async () => {
    const trouble = await serviceWith([
      { id: "card_1", deck_id: "d", front: "Q", back: "A", lapses: 4 },
      { id: "rcard_1", deck_id: "d", front: "A", back: "Q", lapses: 3 },
      { id: "card_2", deck_id: "d", front: "Q2", back: "A2", lapses: 5 },
    ]).getTroubleCards(["d"], 3);
    expect(trouble.total).toBe(2);
    expect(trouble.cards.map((c) => [c.id, c.lapses])).toEqual([
      ["card_1", 7],
      ["card_2", 5],
    ]);
  });

  it("keeps a reverse card whose note card is no leech, and shows the top few", async () => {
    const trouble = await serviceWith([
      { id: "rcard_9", deck_id: "d", front: "A", back: "Q", lapses: 6 },
      { id: "card_3", deck_id: "d", front: "x", back: "y", lapses: 4 },
      { id: "card_4", deck_id: "d", front: "z", back: "w", lapses: 3 },
    ]).getTroubleCards(["d"], 3, 2);
    expect(trouble.total).toBe(3);
    expect(trouble.cards.map((c) => c.id)).toEqual(["rcard_9", "card_3"]);
  });
});
