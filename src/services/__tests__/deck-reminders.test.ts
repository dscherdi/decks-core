import { batchesCover, BATCH_MINUTES, cardsPerBatch, partMinutes, partSize, shareBatches, takeBatch } from "../deck-reminders";

/** Due cards take 10 seconds and new ones 30, so a batch holds up to 60 due or 20 new ones. */
const pace = { secondsPerReviewCard: 10, secondsPerNewCard: 30, batchMinutes: BATCH_MINUTES };
const due = (reviews: number) => ({ reviews, newCards: 0 });

describe("takeBatch", () => {
  const size = (left: number, times: number): number => partSize(takeBatch(due(left), times, pace));

  it("shares what is left between the times left", () => {
    expect([size(32, 2), size(33, 2), size(30, 4), size(90, 2)]).toEqual([16, 17, 8, 45]);
  });

  it("holds at least 5 cards, never more than are left, and takes a small rest along", () => {
    expect([size(12, 4), size(10, 2), size(7, 2), size(3, 4), size(0, 2)]).toEqual([5, 5, 7, 3, 0]);
  });

  it("holds no more than fit into its minutes", () => {
    expect(size(200, 1)).toBe(60);
    expect(takeBatch({ reviews: 0, newCards: 200 }, 1, pace)).toEqual({ reviews: 0, newCards: 20 });
    expect(takeBatch({ reviews: 30, newCards: 40 }, 1, pace)).toEqual({ reviews: 30, newCards: 10 });
    for (let reviews = 0; reviews <= 80; reviews += 7) {
      expect(partMinutes(takeBatch({ reviews, newCards: 50 }, 1, pace), pace)).toBeLessThanOrEqual(BATCH_MINUTES);
    }
  });

  it("follows the minutes of its reminder", () => {
    expect([5, 10, 30].map((batchMinutes) => partSize(takeBatch(due(200), 1, { ...pace, batchMinutes })))).toEqual([30, 60, 180]);
  });

  it("still holds a card that takes longer than that", () => {
    expect(takeBatch(due(4), 1, { ...pace, secondsPerReviewCard: 900, secondsPerNewCard: 900 })).toEqual(due(1));
  });

  it("takes due cards before new ones", () => {
    expect(takeBatch({ reviews: 22, newCards: 10 }, 2, pace)).toEqual({ reviews: 16, newCards: 0 });
    expect(takeBatch({ reviews: 6, newCards: 10 }, 1, pace)).toEqual({ reviews: 6, newCards: 10 });
  });

  it("holds the smaller size after days away", () => {
    expect(takeBatch({ reviews: 60, newCards: 10 }, 1, pace, 10)).toEqual({ reviews: 10, newCards: 0 });
  });
});

describe("cardsPerBatch", () => {
  it("says what one batch holds when the day has more", () => {
    const left = { reviews: 30, newCards: 40 };
    expect(cardsPerBatch(left, pace)).toBe(partSize(takeBatch(left, 1, pace)));
  });

  it("goes on in the same mix when the day has less", () => {
    expect(cardsPerBatch({ reviews: 10, newCards: 10 }, pace)).toBe(30);
    expect(cardsPerBatch(due(60), pace)).toBe(60);
  });

  it("says nothing without cards", () => {
    expect(cardsPerBatch(due(0), pace)).toBeNull();
  });
});

describe("shareBatches", () => {
  it("gives today's part in turn until nothing is left", () => {
    expect(shareBatches({ reviews: 22, newCards: 10 }, 2, pace)).toEqual([
      { reviews: 16, newCards: 0 },
      { reviews: 6, newCards: 10 },
    ]);
    expect(shareBatches(due(6), 3, pace).map(partSize)).toEqual([6, 0, 0]);
    expect(shareBatches(due(300), 3, pace).map(partSize)).toEqual([60, 60, 60]);
  });

  it("never loses or invents a card while the times can hold them", () => {
    for (let left = 0; left <= 240; left++) {
      const shared = shareBatches(due(left), 4, pace).map(partSize);
      expect(shared.reduce((sum, cards) => sum + cards, 0)).toBe(left);
    }
  });
});

describe("batchesCover", () => {
  it("knows when the day's batches are too few", () => {
    expect(batchesCover(due(120), 2, pace)).toBe(true);
    expect(batchesCover(due(121), 2, pace)).toBe(false);
    expect(batchesCover({ reviews: 0, newCards: 41 }, 2, pace)).toBe(false);
  });
});
