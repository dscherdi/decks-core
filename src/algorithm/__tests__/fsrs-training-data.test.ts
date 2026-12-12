import { cardHistories, packHistories, type TrainingLog } from "../fsrs-training-data";

const at = (day: number, hour = 9): string => new Date(Date.UTC(2026, 0, 1 + day, hour)).toISOString();

describe("review history for weight training", () => {
  it("orders each card's reviews and measures the gaps in days", () => {
    const logs: TrainingLog[] = [
      { flashcardId: "b", reviewedAt: at(0), rating: 3 },
      { flashcardId: "a", reviewedAt: at(3), rating: 3 },
      { flashcardId: "a", reviewedAt: at(0), rating: 1 },
      { flashcardId: "a", reviewedAt: at(0, 21), rating: 3 },
    ];
    expect(cardHistories(logs)).toEqual([
      { cardId: "b", startDay: Date.parse(at(0)) / 86_400_000, reviews: [{ rating: 3, deltaDays: 0 }] },
      {
        cardId: "a",
        startDay: Date.parse(at(0)) / 86_400_000,
        reviews: [
          { rating: 1, deltaDays: 0 },
          { rating: 3, deltaDays: 0.5 },
          { rating: 3, deltaDays: 2.5 },
        ],
      },
    ]);
  });

  it("starts a fresh history where a card was new again, and skips unusable logs", () => {
    const logs: TrainingLog[] = [
      { flashcardId: "a", reviewedAt: at(0), rating: 3, oldState: "new" },
      { flashcardId: "a", reviewedAt: at(5), rating: 3, oldState: "review" },
      { flashcardId: "a", reviewedAt: at(9), rating: 2, oldState: "new" },
      { flashcardId: "a", reviewedAt: "not a date", rating: 3 },
      { flashcardId: "a", reviewedAt: at(12), rating: 7 },
    ];
    expect(cardHistories(logs).map((history) => history.reviews)).toEqual([
      [
        { rating: 3, deltaDays: 0 },
        { rating: 3, deltaDays: 5 },
      ],
      [{ rating: 2, deltaDays: 0 }],
    ]);
  });

  it("counts gaps in whole study days when given the rollover hour", () => {
    const local = (day: number, hour: number): string => new Date(2026, 0, 1 + day, hour).toISOString();
    const logs: TrainingLog[] = [
      { flashcardId: "a", reviewedAt: local(0, 22), rating: 3 },
      { flashcardId: "a", reviewedAt: local(1, 7), rating: 3 },
      { flashcardId: "a", reviewedAt: local(1, 23), rating: 3 },
      { flashcardId: "a", reviewedAt: local(2, 3), rating: 3 },
    ];
    expect(cardHistories(logs, { nextDayStartsAt: 4 })[0].reviews.map((r) => r.deltaDays)).toEqual([0, 1, 0, 0]);
  });

  it("packs histories into flat arrays", () => {
    const packed = packHistories([
      { cardId: "a", startDay: 20000.5, reviews: [{ rating: 3, deltaDays: 0 }, { rating: 1, deltaDays: 4.5 }] },
      { cardId: "b", startDay: 20001, reviews: [{ rating: 4, deltaDays: 0 }] },
    ]);
    expect(Array.from(packed.lengths)).toEqual([2, 1]);
    expect(Array.from(packed.startDays)).toEqual([20000.5, 20001]);
    expect(Array.from(packed.ratings)).toEqual([3, 1, 4]);
    expect(Array.from(packed.deltas)).toEqual([0, 4.5, 0]);
  });
});
