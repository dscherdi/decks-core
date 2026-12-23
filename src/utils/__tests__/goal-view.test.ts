import { formatMessage } from "../../i18n/message";
import { LOCALES } from "../../i18n/locales";
import { dateAfter, MAX_GOAL_DAYS, type GoalPlan } from "../../services/goal-planner";
import type { GoalCover } from "../../services/goal-cover";
import type { GoalEntry } from "../../services/goal-progress";
import type { TreeNode } from "../deck-tree";
import {
  goalDate,
  goalLeastText,
  goalLoadText,
  goalProblem,
  goalScopeOf,
  goalSpans,
  goalCoverText,
  goalsTodayText,
  goalText,
  type GoalText,
  goalWhen,
  hasStudyDay,
  minuteChoices,
  shownMinutes,
  weekBars,
  weekdayNames,
} from "../goal-view";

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
  course: null,
  deckIds: ["a"],
  decksToday: [{ id: "a", done: 0, due: 7 }],
  daysLeft: 52,
  total: 480,
  cards: 480,
  seen: 170,
  newPerDay: 10,
  newLeft: 10,
  due: 7,
  late: 0,
  studiedToday: false,
  done: 0,
  today: 17,
  day: "open",
  status: "onTrack",
  missed: 0,
  paceBefore: 10,
  unseen: 0,
  minutesForAll: 7,
  minutes: 3.2,
  remembered: 0.94,
  kept: null,
  next: null,
  ...over,
});

const en = LOCALES.en.goals;
/** With plain spaces where the texts keep a fact on one line. */
const plain = (value: string): string => value.replace(/\u00a0/g, " ");
const text = (over: Partial<GoalEntry> = {}, today = "2027-01-05"): GoalText =>
  JSON.parse(plain(JSON.stringify(goalText(entry(over), today, en, "en-GB"))));

describe("what a goal shows", () => {
  it("adds a goal's own minutes to the choices in order", () => {
    expect(minuteChoices(null)).toEqual(minuteChoices(10));
    expect(minuteChoices(25)).toEqual([5, 10, 15, 20, 25, 30, 45, 60, 90, 120]);
  });

  it("offers no time a day below the least one, but keeps the one chosen", () => {
    expect(minuteChoices(null, 4)).toEqual(minuteChoices(null));
    expect(minuteChoices(null, 12)).toEqual([12, 15, 20, 30, 45, 60, 90, 120]);
    expect(minuteChoices(5, 45)).toEqual([5, 45, 60, 90, 120]);
    expect(minuteChoices(null, 150)).toEqual([150]);
  });

  it("says why short times are missing, only when some are", () => {
    const solved = (least: number, newPerDay: number) => ({ least, full: { newPerDay } });
    expect(goalLeastText(solved(5, 3), en, "en")).toBeNull();
    expect(goalLeastText(solved(12, 3), en, "en")).toBe("At your pace, the reviews and one new card a day take about 12 min.");
    expect(goalLeastText(solved(12, 0), en, "en")).toBe("At your pace, the reviews alone take about 12 min a day.");
  });

  it("shows half a year by week and anything longer by month", () => {
    const span = { newMinutes: 1, reviewMinutes: 1 };
    const plan = (weeks: number): Pick<GoalPlan, "weeks" | "months"> => ({ weeks: Array.from({ length: weeks }, () => span), months: [span, span] });
    expect(goalSpans(plan(26))).toMatchObject({ unit: "week", spans: { length: 26 } });
    expect(goalSpans(plan(27))).toMatchObject({ unit: "month", spans: { length: 2 } });
  });

  it("writes the date and the days until it in the language", () => {
    expect(plain(goalDate("2027-02-12", "en-GB", "2027-01-05"))).toBe("12 Feb");
    expect(plain(goalDate("2028-02-12", "en-GB", "2027-01-05"))).toBe("12 Feb 2028");
    // Past the turn of the year, a near date needs none; one that is over does.
    expect(plain(goalDate("2027-02-12", "en-GB", "2026-12-23"))).toBe("12 Feb");
    expect(plain(goalDate("2027-12-01", "en-GB", "2026-12-23"))).toBe("1 Dec 2027");
    expect(plain(goalDate("2026-12-20", "en-GB", "2027-01-02"))).toBe("20 Dec 2026");
    expect(plain(goalDate(`${new Date().getFullYear()}-02-12`, "en-GB"))).toBe("12 Feb");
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

describe("goalProblem", () => {
  const today = "2026-12-23";
  const every = [0, 1, 2, 3, 4, 5, 6];

  it("tells an unfinished, past or far date from missing study days", () => {
    // A date field gives an empty value for a date like 30 February.
    expect(goalProblem(today, "", every)).toBe("badDate");
    expect(goalProblem(today, today, every)).toBe("pastDate");
    expect(goalProblem(today, "0002-02-28", every)).toBe("pastDate");
    expect(goalProblem(today, dateAfter(today, MAX_GOAL_DAYS + 1), every)).toBe("farDate");
    expect(goalProblem(today, "2027-02-28", [])).toBe("noDays");
    expect(goalProblem(today, "2026-12-24", [4])).toBe("noDays");
  });

  it("takes any date from tomorrow to three years ahead", () => {
    expect(dateAfter(today, MAX_GOAL_DAYS)).toBe("2029-12-23");
    for (const date of ["2026-12-24", "2027-02-28", "2028-02-29", "2029-12-23"]) expect(goalProblem(today, date, every)).toBeNull();
  });
});

describe("what a goal can be set on", () => {
  it("is a deck, folder or tag, not a heading of the list or an archived deck", () => {
    expect(goalScopeOf({ ...node, id: "dir:University", kind: "folder" })).toBe("folder:University");
    expect(goalScopeOf({ ...node, kind: "section" })).toBeNull();
  });
});

describe("what a set goal says", () => {
  it("names the next study day", () => {
    expect(text({ next: { days: 1, newCards: 10, due: 6 } }).next).toBe("Tomorrow: 10 new, 6 due");
    expect(text({ next: { days: 3, newCards: 0, due: 6 } }).next).toBe("Friday: 0 new, 6 due");
  });

  it("keeps a date and a time on one line", () => {
    expect(goalText(entry(), "2027-01-05", en, "en-GB").line).toBe("3\u00a0min · by\u00a012\u00a0Feb");
  });

  it("adds the year only when the date is far away", () => {
    expect(text({}, "2026-12-22")).toMatchObject({ by: "by 12 Feb", date: "12 Feb" });
    expect(text({}, "2025-12-22")).toMatchObject({ by: "by 12 Feb 2027", date: "12 Feb 2027" });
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
});

describe("the goal texts of every language", () => {
  const values = {
    name: "A", weekday: "B", when: "C", minutes: "4", count: 3, total: 480, seen: "170", busy: "9", date: "D", percent: "94%", seconds: "7",
    perDay: "5", day: "E", fresh: "6", due: "8", now: "11", before: "10", unseen: "152", decks: 2, done: "14", kept: "29%",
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

describe("a goal's row and panel", () => {
  it("names what is left and by when, before and after a start", () => {
    expect(text()).toMatchObject({ line: "3 min · by 12 Feb", today: "17 cards today", action: "Start", until: "Until 12 Feb", when: "in 52 days" });
    const started = text({ studiedToday: true, done: 14, today: 30 });
    expect(started).toMatchObject({ line: "3 min left · by 12 Feb", today: "14 of 30 today", action: "Continue" });
    expect(text({ minutes: null }).line).toBe("by 12 Feb");
  });

  it("offers to study ahead once today is done", () => {
    const next = { days: 1, newCards: 10, due: 6 };
    expect(text({ day: "done", newLeft: 0, due: 0, next })).toMatchObject({
      line: "Done · by 12 Feb",
      today: "Done for today",
      next: "Tomorrow: 10 new, 6 due",
      action: "Study ahead",
      time: null,
    });
    expect(text({ day: "done", newLeft: 0, due: 0 }).action).toBeNull();
  });

  it("names the next weekday on a day off", () => {
    const off = text({ day: "off", newLeft: 0, due: 0, next: { days: 3, newCards: 10, due: 6 } });
    expect(off).toMatchObject({ line: "No study day today · by 12 Feb", next: "Friday: 10 new, 6 due" });
  });

  it("shows how much was seen and would be kept, the second only once it is known", () => {
    expect(text()).toMatchObject({ seen: "170 of 480", sum: "35% seen", kept: null });
    expect(text({ kept: 0.29 })).toMatchObject({ kept: "29%", sum: "35% seen, 29% remembered if you stop now" });
  });

  it("says what the plan comes to while it holds", () => {
    expect(text()).toMatchObject({ onTrack: "On track for about 94%", news: null });
    expect(text({ remembered: null }).onTrack).toBe("On track");
    expect(text({ status: "missed", missed: 2 }).onTrack).toBeNull();
  });

  it("offers a new date once it is over", () => {
    expect(text({ day: "passed", daysLeft: -1, seen: 480 })).toMatchObject({ line: "You have seen all 480 cards.", when: "12 Feb", action: "Set a new date" });
    expect(text({ day: "passed", daysLeft: -1 }).line).toBe("You have seen 170 of 480 cards.");
  });

  it("puts every goal's day in one line", () => {
    const line = (done: number, today: number, minutes: number | null, day: GoalEntry["day"] = "open") =>
      goalsTodayText({ done, today, minutes }, [entry({ day })], en, "en-GB");
    expect(line(31, 157, 21)).toBe("31 of 157 today · 21 min left");
    expect(line(0, 40, 9)).toBe("40 cards today · 9 min");
    expect(line(31, 157, null)).toBe("31 of 157 today");
    expect(line(20, 20, 0)).toBe("Done for today");
    expect(line(0, 0, 0, "done")).toBe("Done for today");
    expect(line(0, 0, 0, "off")).toBe("No study day today");
    expect(line(0, 0, 0, "passed")).toBe("");
  });

  it("names what it covers", () => {
    const cover = { scope: "", name: "University", course: null, deckIds: ["a", "b", "c"], decks: [] };
    const words = (over: Partial<GoalCover>) => goalCoverText({ ...cover, kind: "folder", ...over }, LOCALES.en, "en");
    expect(words({})).toBe("Folder · 3 decks");
    expect(words({ kind: "package" })).toBe("Decks library · 3 decks");
    expect(words({ kind: "deck", deckIds: ["a"] })).toBe("Deck");
    expect(words({ kind: "deck", course: "German A2" })).toBe("German A2");
  });
});
