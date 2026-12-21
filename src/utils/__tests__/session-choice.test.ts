import { choiceCounts, choiceServes, splitDue } from "../session-choice";

describe("session choice", () => {
  it("counts each choice within the session's numbers", () => {
    expect(choiceCounts({ late: 20, today: 4, fresh: 8 }, 5, 10)).toEqual({ all: 15, late: 10, today: 4, new: 5 });
  });

  it("serves no new cards for late or today's cards, and no reviews for new cards alone", () => {
    expect(choiceServes("all")).toEqual({ fresh: true, reviews: true });
    expect(choiceServes("late")).toEqual({ fresh: false, reviews: true });
    expect(choiceServes("today")).toEqual({ fresh: false, reviews: true });
    expect(choiceServes("new")).toEqual({ fresh: true, reviews: false });
  });

  it("gives today's due cards the offer before late ones", () => {
    expect(splitDue(10, 30, 26)).toEqual({ today: 4, late: 6 });
    expect(splitDue(3, 30, 26)).toEqual({ today: 3, late: 0 });
  });
});
