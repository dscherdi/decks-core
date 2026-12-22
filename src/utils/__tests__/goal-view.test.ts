import { formatMessage } from "../../i18n/message";
import { LOCALES } from "../../i18n/locales";
import type { GoalEntry } from "../../services/goal-progress";
import type { TreeNode } from "../deck-tree";
import { goalDate, goalLoadText, goalScopeOf, goalText, goalWhen, hasStudyDay, minuteChoices, shownMinutes, weekBars, weekdayNames } from "../goal-view";

const node: TreeNode = {
  id: "deck_a",
  kind: "leaf",
  name: "Analysis I",
  depth: 0,
  children: [],
  deckIds: ["deck_a"],
  newCount: 0,
  dueCount: 0,
  hasLimit: false,
  pinned: false,
};

const entry = (over: Partial<GoalEntry> = {}): GoalEntry => ({
  goal: { scope: "deck:a", targetDate: "2027-02-12", studyDays: [1, 2, 3, 4, 5], minutes: null, cards: null, modified: "2026-12-22T10:00:00.000Z" },
  name: "Analysis I",
  kind: "deck",
  deckIds: ["a"],
  daysLeft: 52,
  total: 480,
  cards: 480,
  seen: 170,
  newPerDay: 10,
  newLeft: 10,
  due: 7,
  late: 0,
  studiedToday: false,
  day: "open",
  status: "onTrack",
  missed: 0,
  paceBefore: 10,
  unseen: 0,
  minutesForAll: 7,
  minutes: 3.2,
  remembered: 0.94,
  next: null,
  ...over,
});

const en = LOCALES.en.goals;
const text = (over: Partial<GoalEntry> = {}) => goalText(entry(over), "2026-12-22", en, "en-GB");

describe("what a goal shows", () => {
  it("adds a goal's own minutes to the choices in order", () => {
    expect(minuteChoices(null)).toEqual(minuteChoices(10));
    expect(minuteChoices(25)).toEqual([5, 10, 15, 20, 25, 30, 45, 60, 90, 120]);
  });

  it("writes the date and the days until it in the language", () => {
    expect(goalDate("2027-02-12", "en-GB")).toBe("12 Feb");
    expect(goalWhen(1, "en")).toBe("tomorrow");
    expect(goalWhen(52, "de")).toBe("in 52 Tagen");
  });

  it("lines the weekday names up with Date.getDay", () => {
    expect(weekdayNames("en").map((name) => name.long)[0]).toBe("Sunday");
    expect(weekdayNames("en")[5].short).toBe("Fri");
  });

  it("never shows no minutes while something is left", () => {
    expect(shownMinutes(0.2)).toBe(1);
    expect(shownMinutes(6.6)).toBe(7);
  });

  it("scales the weeks to the busiest one", () => {
    expect(weekBars([{ newMinutes: 5, reviewMinutes: 15 }, { newMinutes: 0, reviewMinutes: 10 }])).toEqual([
      { fresh: 25, review: 75 },
      { fresh: 0, review: 50 },
    ]);
    expect(weekBars([{ newMinutes: 0, reviewMinutes: 0 }])).toEqual([{ fresh: 0, review: 0 }]);
  });

  it("names the busy day only when it runs longer", () => {
    expect(goalLoadText({ averageMinutes: 4, busiestMinutes: 4.3 }, en, "en")).toBe("About 4 min a day with reviews");
    expect(goalLoadText({ averageMinutes: 4, busiestMinutes: 9 }, en, "en")).toBe("About 4 min a day with reviews, 9 on a busy day");
  });
});

describe("hasStudyDay", () => {
  // 2026-12-22 is a Tuesday.
  it("counts today and the days before the date, not the date itself", () => {
    expect(hasStudyDay("2026-12-22", "2026-12-23", [2])).toBe(true);
    expect(hasStudyDay("2026-12-22", "2026-12-23", [3])).toBe(false);
    expect(hasStudyDay("2026-12-22", "2027-01-20", [0])).toBe(true);
    expect(hasStudyDay("2026-12-22", "2027-01-20", [])).toBe(false);
  });
});

describe("what a goal can be set on", () => {
  it("is a deck, folder or tag, not a heading of the list or an archived deck", () => {
    expect(goalScopeOf({ ...node, id: "dir:University", kind: "folder" })).toBe("folder:University");
    expect(goalScopeOf({ ...node, kind: "section" })).toBeNull();
  });
});

describe("what a set goal says", () => {
  it("names the date and today's part", () => {
    expect(text()).toEqual({
      title: "Analysis I by 12 Feb",
      date: "12 Feb",
      when: "in 52 days",
      seen: "170 of 480 cards seen",
      time: "about 3 min",
      next: null,
      news: null,
    });
    expect(text({ studiedToday: true, minutes: null }).time).toBeNull();
    expect(text({ studiedToday: true }).time).toBe("about 3 min left today");
  });

  it("names the next study day", () => {
    expect(text({ next: { days: 1, newCards: 10, due: 6 } }).next).toBe("Tomorrow: 10 new, 6 due");
    expect(text({ next: { days: 3, newCards: 0, due: 6 } }).next).toBe("Friday: 0 new, 6 due");
  });

  it("says when days were missed, with the pace only when it rose", () => {
    expect(text({ status: "missed", missed: 2, newPerDay: 11 }).news).toBe(
      "2 study days were missed, so it is now 11 new a day instead of 10. The plan still reaches all 480 cards by 12 Feb."
    );
    expect(text({ status: "missed", missed: 1 }).news).toBe("One study day was missed. The plan still reaches all 480 cards by 12 Feb.");
  });

  it("says what stays unseen when time is too little, and the minutes that would do", () => {
    const goal = { ...entry().goal, minutes: 10 };
    const short = { goal, status: "tooLittleTime" as const, unseen: 152, minutesForAll: 13.4 };
    expect(text(short).news).toBe("At about 10 min a day, 152 of 480 cards would stay unseen. About 14 min a day reaches all of them.");
    expect(text({ ...short, minutesForAll: 500 }).news).toBe("At about 10 min a day, 152 of 480 cards would stay unseen.");
  });

  it("keeps the name alone once the date is over", () => {
    expect(text({ day: "passed", daysLeft: -3 })).toMatchObject({ title: "Analysis I", when: "12 Feb" });
  });
});

describe("the goal texts of every language", () => {
  const values = {
    name: "A", weekday: "B", when: "C", minutes: "4", count: 3, total: 480, seen: "170", busy: "9", date: "D", percent: "94%", seconds: "7",
    perDay: "5", day: "E", fresh: "6", due: "8", now: "11", before: "10", unseen: "152", decks: 2,
  };
  it.each(Object.keys(LOCALES) as (keyof typeof LOCALES)[])("%s fills every placeholder", (code) => {
    const goals = LOCALES[code].goals;
    for (const key of Object.keys(goals) as (keyof typeof goals)[]) {
      const filled = formatMessage(goals[key], values, code);
      expect(filled).not.toMatch(/[{}#]/);
      expect(filled.trim()).not.toBe("");
    }
  });
});
