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

  it("measures exact fractional gaps in exact mode, keeping same-day reviews and ignoring the rollover", () => {
    const local = (day: number, hour: number, minute = 0): string => new Date(2026, 0, 1 + day, hour, minute).toISOString();
    const logs: TrainingLog[] = [
      { flashcardId: "a", reviewedAt: local(0, 22), rating: 1, oldState: "new" },
      { flashcardId: "a", reviewedAt: local(0, 22, 10), rating: 3, oldState: "learning" },
      { flashcardId: "a", reviewedAt: local(1, 7), rating: 3, oldState: "review" },
      { flashcardId: "a", reviewedAt: local(1, 23), rating: 3, oldState: "review" },
      { flashcardId: "a", reviewedAt: local(4, 11), rating: 2, oldState: "new" },
      { flashcardId: "a", reviewedAt: local(4, 11, 30), rating: 3, oldState: "learning" },
    ];
    const histories = cardHistories(logs, { exact: true, nextDayStartsAt: 4 });
    expect(histories.map((h) => h.startDay)).toEqual([Date.parse(local(0, 22)) / 86_400_000, Date.parse(local(4, 11)) / 86_400_000]);
    const gaps = histories.map((h) => h.reviews.map((r) => r.deltaDays));
    expect(gaps).toHaveLength(2);
    [[0, 10 / 1440, 530 / 1440, 16 / 24], [0, 30 / 1440]].forEach((expected, i) =>
      expected.forEach((gap, j) => expect(gaps[i][j]).toBeCloseTo(gap, 12))
    );
    expect(cardHistories(logs, { exact: true })).toEqual(histories);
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

describe("histories training leaves out", () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n, 12)).toISOString();

  it("drops a state an import wrote and the part-way history after it", () => {
    const histories = cardHistories(
      [
        { id: "log_migrate_a", flashcardId: "a", reviewedAt: day(0), rating: 3, oldState: "new" },
        { id: "log_1", flashcardId: "a", reviewedAt: day(10), rating: 3, oldState: "review" },
        { id: "log_2", flashcardId: "a", reviewedAt: day(30), rating: 1, oldState: "review" },
      ],
      { exact: true }
    );
    expect(histories).toEqual([]);
  });

  it("drops a history that begins part-way until the card starts over", () => {
    const histories = cardHistories(
      [
        { flashcardId: "b", reviewedAt: day(0), rating: 3, oldState: "review" },
        { flashcardId: "b", reviewedAt: day(5), rating: 3, oldState: "review" },
        { flashcardId: "b", reviewedAt: day(40), rating: 2, oldState: "new" },
        { flashcardId: "b", reviewedAt: day(42), rating: 3, oldState: "review" },
      ],
      { exact: true }
    );
    expect(histories).toHaveLength(1);
    expect(histories[0].reviews.map((r) => r.rating)).toEqual([2, 3]);
  });
});
