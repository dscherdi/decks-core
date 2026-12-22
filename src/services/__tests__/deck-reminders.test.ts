import { batchesCover, batchSize, partSize, shareBatches, takeBatch } from "../deck-reminders";

describe("batchSize", () => {
  it("shares what is left between the times left", () => {
    expect(batchSize(32, 2)).toBe(16);
    expect(batchSize(33, 2)).toBe(17);
    expect(batchSize(30, 4)).toBe(8);
  });

  it("stays between 5 and 20 cards", () => {
    expect(batchSize(90, 2)).toBe(20);
    expect(batchSize(12, 4)).toBe(5);
    expect(batchSize(200, 1)).toBe(20);
  });

  it("never offers more than is left, and takes a small rest along", () => {
    expect(batchSize(0, 2)).toBe(0);
    expect(batchSize(3, 4)).toBe(3);
    expect(batchSize(7, 2)).toBe(7);
    expect(batchSize(10, 2)).toBe(5);
  });
});

describe("takeBatch", () => {
  it("takes due cards before new ones", () => {
    expect(takeBatch({ reviews: 22, newCards: 10 }, 2)).toEqual({ reviews: 16, newCards: 0 });
    expect(takeBatch({ reviews: 6, newCards: 10 }, 1)).toEqual({ reviews: 6, newCards: 10 });
  });

  it("holds the smaller size after days away", () => {
    expect(takeBatch({ reviews: 60, newCards: 10 }, 1, 10)).toEqual({ reviews: 10, newCards: 0 });
  });
});

describe("shareBatches", () => {
  it("gives today's part in turn until nothing is left", () => {
    expect(shareBatches({ reviews: 22, newCards: 10 }, 2)).toEqual([
      { reviews: 16, newCards: 0 },
      { reviews: 6, newCards: 10 },
    ]);
    expect(shareBatches({ reviews: 6, newCards: 0 }, 3).map(partSize)).toEqual([6, 0, 0]);
    expect(shareBatches({ reviews: 100, newCards: 0 }, 3).map(partSize)).toEqual([20, 20, 20]);
  });

  it("never loses or invents a card while the times can hold them", () => {
    for (let left = 0; left <= 80; left++) {
      const shared = shareBatches({ reviews: left, newCards: 0 }, 4).map(partSize);
      expect(shared.reduce((sum, size) => sum + size, 0)).toBe(left);
    }
  });
});

describe("batchesCover", () => {
  it("knows when the day's batches are too few", () => {
    expect(batchesCover({ reviews: 30, newCards: 10 }, 2)).toBe(true);
    expect(batchesCover({ reviews: 31, newCards: 10 }, 2)).toBe(false);
  });
});
