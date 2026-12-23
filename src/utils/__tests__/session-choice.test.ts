import { choiceCounts, choiceServes, lengthChoices, sessionStart, splitDue, typedNumber } from "../session-choice";

describe("session choice", () => {
  it("counts each choice within the session's numbers", () => {
    const numbers = { newCards: 5, dueCards: 10, lateCards: 12 };
    expect(choiceCounts({ late: 20, today: 4, fresh: 8 }, numbers)).toEqual({ all: 21, late: 12, today: 4, new: 5 });
  });

  it("uses only the numbers of the cards it brings", () => {
    expect(choiceServes("all")).toEqual({ newCards: true, dueCards: true, lateCards: true });
    expect(choiceServes("late")).toEqual({ newCards: false, dueCards: false, lateCards: true });
    expect(choiceServes("today")).toEqual({ newCards: false, dueCards: true, lateCards: false });
    expect(choiceServes("new")).toEqual({ newCards: true, dueCards: false, lateCards: false });
  });

  it("starts from the default numbers when the decks share no daily limit", () => {
    const large = { late: 2296, today: 4, fresh: 22604, newOffer: 22604, reviewOffer: 2300, newPerDay: null, reviewsPerDay: null };
    expect(sessionStart(large)).toEqual({ newCards: 20, dueCards: 4, lateCards: 100 });
    expect(sessionStart({ ...large, late: 900, today: 700, reviewOffer: 1600 })).toEqual({ newCards: 20, dueCards: 100, lateCards: 100 });
    expect(sessionStart({ ...large, late: 6, today: 3, fresh: 8, newOffer: 8, reviewOffer: 9 })).toEqual({ newCards: 8, dueCards: 3, lateCards: 6 });
  });

  it("starts from the shared daily limits, within what today still offers", () => {
    const limited = { late: 300, today: 200, fresh: 500, newOffer: 30, reviewOffer: 250, newPerDay: 30, reviewsPerDay: 250 };
    expect(sessionStart(limited)).toEqual({ newCards: 30, dueCards: 200, lateCards: 50 });
    expect(sessionStart({ ...limited, newOffer: 12, reviewOffer: 90 })).toEqual({ newCards: 12, dueCards: 90, lateCards: 0 });
    expect(sessionStart({ ...limited, newOffer: 840, reviewOffer: 500 })).toEqual({ newCards: 30, dueCards: 200, lateCards: 50 });
  });

  it("gives today's due cards the offer before late ones", () => {
    expect(splitDue(10, 30, 26)).toEqual({ today: 4, late: 6 });
    expect(splitDue(3, 30, 26)).toEqual({ today: 3, late: 0 });
  });
});

describe("what the options sheet lets one set", () => {
  it("reads a typed number whatever separates its thousands", () => {
    expect(typedNumber("1,234")).toBe(1234);
    expect(typedNumber("1\u202f234")).toBe(1234);
    expect(typedNumber("\u0661\u0662\u0663")).toBe(123);
    expect(typedNumber("\u06f4\u06f5")).toBe(45);
    expect(typedNumber("")).toBeNull();
  });

  it("offers the present length among the usual ones", () => {
    expect(lengthChoices(25)).toEqual([10, 15, 20, 25, 30, 45, 60, 90]);
    expect(lengthChoices(35)).toContain(35);
  });
});
