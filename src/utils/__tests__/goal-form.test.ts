import { getMaxIntervalDaysForProfile, getMinMinutesForProfile } from "../../algorithm/fsrs-weights";
import { FSRS7_DEFAULT_WEIGHTS } from "../../algorithm/fsrs7";
import { LOCALES } from "../../i18n/locales";
import { goalWays, planGoal, solveGoal, type GoalPlan, type GoalStudy } from "../../services/goal-planner";
import { DEFAULT_GOAL_FILL, EVERY_WEEKDAY, LATE_DAYS } from "../../services/study-goal";
import { DEFAULT_GRADE_SPLIT, fsrs7SimulationModel } from "../../services/study-simulation";
import {
  anywayText,
  draftProblem,
  draftTerms,
  fillRows,
  fillSummary,
  firstMinutes,
  goalDraft,
  leastMinutes,
  farText,
  thereText,
  levelShares,
  longToday,
  minuteChoices,
  misfitText,
  newGoalDraft,
  paceText,
  planHeadline,
  wayTexts,
  withFill,
  type GoalDraft,
} from "../goal-form";

const TODAY = "2026-12-22";
const t = LOCALES.en;
const plain = (value: string): string => value.replace(/\u00a0/g, " ");

const model = fsrs7SimulationModel(FSRS7_DEFAULT_WEIGHTS, 0.9, getMinMinutesForProfile("STANDARD"), getMaxIntervalDaysForProfile("STANDARD"));
const cards = Array.from({ length: 60 }, (_, i) => ({ state: model.step(model.first(3), 3, 10, false), lastReview: -30, dueDay: i < 40 ? -5 : i - 40 }));
const limits = { newPerDay: [], reviewLimit: Infinity, firstDayReviewLimit: Infinity };
const study: GoalStudy = {
  today: TODAY,
  setOn: TODAY,
  now: 0.5,
  decks: [
    { deck: { model, cards, ...limits }, unseen: 120 },
    { deck: { model, cards: [], ...limits }, unseen: 60 },
  ],
  grades: DEFAULT_GRADE_SPLIT,
  secondsPerReview: 8,
  total: 240,
  seen: 60,
  learnedToday: 0,
  reviewedToday: [],
  usualMinutes: 12,
  longestMinutes: 20,
  newOrder: "note",
};
const draft = (more: Partial<GoalDraft> = {}): GoalDraft => ({ ...newGoalDraft(TODAY), date: "2027-02-02", ...more });
const plan = (more: Partial<GoalDraft> = {}): GoalPlan => planGoal(study, draftTerms(draft(more)), undefined, 1);

describe("a goal's form", () => {
  it("starts a month ahead with every weekday and the default fill", () => {
    expect(draftTerms(newGoalDraft(TODAY))).toEqual({
      targetDate: "2027-01-21",
      level: null,
      levelShare: 0.9,
      studyDays: EVERY_WEEKDAY,
      minutes: null,
      cards: null,
      fill: DEFAULT_GOAL_FILL,
    });
  });

  it("opens a stored goal as it is, with a date still ahead", () => {
    const stored = { ...draftTerms(draft({ by: "level", level: "strong", levelShare: 0.75, minutes: 45 })), targetDate: "2027-06-01" };
    expect(goalDraft(stored, TODAY)).toMatchObject({ by: "level", level: "strong", levelShare: 0.75, date: "2027-06-01", minutes: 45 });
    expect(goalDraft({ ...stored, level: null, targetDate: "2026-12-01" }, TODAY)).toMatchObject({ by: "date", date: "2027-01-21" });
  });

  it("gives a level a limit and an end for its late cards", () => {
    const terms = draftTerms(draft({ by: "level", fill: { ...DEFAULT_GOAL_FILL, lateDays: null } }));
    expect(terms).toMatchObject({ level: "mature", minutes: 30, fill: { lateDays: 28 } });
  });

  it("offers minutes from the time one card takes, and keeps the one chosen", () => {
    expect(minuteChoices(null)).toEqual([5, 10, 15, 20, 30, 45, 60, 90, 120]);
    expect(minuteChoices(25)).toContain(25);
    expect(minuteChoices(5, 12)).toEqual([5, 15, 20, 30, 45, 60, 90, 120]);
    expect(minuteChoices(null, 150)).toEqual([150]);
    expect(leastMinutes(null)).toBe(1);
    expect(leastMinutes({ secondsPerReviewCard: 90, secondsPerNewCard: 200 })).toBe(4);
  });

  it("starts with some room above a usual day", () => {
    expect(firstMinutes({ usualMinutes: 25 })).toBe(45);
    expect(firstMinutes({ usualMinutes: 3 })).toBe(5);
    expect(firstMinutes({ usualMinutes: 200 })).toBeNull();
    expect(firstMinutes({ usualMinutes: null })).toBeNull();
  });
});

describe("how the days are filled", () => {
  const rows = (more: Partial<GoalDraft> = {}, known: GoalPlan | null = null) => fillRows(draft(more), study, known, t, "en");
  const row = (key: string, more?: Partial<GoalDraft>, known?: GoalPlan) => {
    const found = rows(more, known).find((each) => each.key === key);
    if (!found) throw new Error(key);
    return found;
  };

  it("names each choice with its value now", () => {
    expect(rows().map((each) => [each.part, each.key])).toEqual([
      ["much", "newCards"],
      ["much", "dueCards"],
      ["much", "lateCards"],
      ["order", "order"],
      ["order", "decks"],
      ["order", "newOrder"],
    ]);
    const known = plan();
    const fresh = row("newCards", {}, known);
    expect([fresh.note, ...fresh.options.slice(0, 2).map(({ label }) => label)]).toEqual(["As many as the date needs", `Automatic, ${known.newPerDay}`, "5"]);
    expect(row("lateCards").note).toBe("40 cards, about 3 a day");
    expect(row("lateCards").options.map(({ label }) => label)).toEqual(["At once", "Over a week", "Over 2 weeks", "Over 4 weeks", "Until the date"]);
    expect(row("lateCards", { by: "level" }).options).toHaveLength(LATE_DAYS.length - 1);
    expect(row("newOrder")).toMatchObject({ note: "From the top of each note", options: [{ label: "In note order" }, {}, {}] });
  });

  it("keeps a number of one's own among the choices, and has no deck order for one deck", () => {
    expect(row("newCards", { fill: { ...DEFAULT_GOAL_FILL, newCards: 12 } }).options.map(({ value }) => value)).toContain("12");
    expect(fillRows(draft(), { ...study, decks: study.decks.slice(0, 1) }, null, t, "en").some(({ key }) => key === "decks")).toBe(false);
  });

  it("reads every offered value back, each to a fill of its own", () => {
    for (const { key, value, options } of rows()) {
      const read = options.map((option) => JSON.stringify(withFill(DEFAULT_GOAL_FILL, key, option.value)));
      expect(new Set(read).size).toBe(options.length);
      expect(withFill(DEFAULT_GOAL_FILL, key, value)).toEqual(DEFAULT_GOAL_FILL);
    }
  });

  it("sums the choices up in one line", () => {
    expect(fillSummary(draft(), 3, t.goals, "en")).toBe("Late cards over 2 weeks, all decks together");
    expect(fillSummary(draft(), 1, t.goals, "en")).toBe("Late cards over 2 weeks");
    const own = draft({ fill: { ...DEFAULT_GOAL_FILL, newCards: 20, lateDays: 0, together: false } });
    expect(fillSummary(own, 3, t.goals, "en")).toBe("Late cards at once, 20 new cards a day, one deck after another");
  });
});

describe("what a plan comes to", () => {
  const headline = (of: Partial<GoalPlan>) => planHeadline({ ...plan(), ...of }, TODAY, t.goals, "en-GB");
  const terms = draftTerms(draft());

  it("names the pace and the time, with the limit or the longest day", () => {
    expect(headline({ newOnAverage: 33, averageMinutes: 29, terms: { ...terms, minutes: 45 } })).toEqual({
      title: "33 new cards a day",
      load: "About 29 min a day, never more than 45",
    });
    expect(headline({ averageMinutes: 29, busiestMinutes: 99 }).load).toBe("About 29 min a day, up to 99 on the longest");
    expect(headline({ newPerDay: 0, averageMinutes: 6, busiestMinutes: 6.2 })).toEqual({ title: "Only reviews", load: "About 6 min a day" });
  });

  it("names the day a level is reached", () => {
    const level = { ...terms, level: "mature" as const, targetDate: "2027-02-23", minutes: 30 };
    const found = headline({ terms: level, days: 63, averageMinutes: 28 });
    expect([plain(found.title), plain(found.load)]).toEqual(["Ready around 23 Feb", "In 63 days, about 28 min a day"]);
  });

  it("says how far a level gets when three years are too short", () => {
    const far = (levels: GoalPlan["levels"], of: Partial<GoalPlan["terms"]> = {}) =>
      farText({ levels, cards: 1000, terms: { ...terms, level: "strong", minutes: 30, ...of } }, t, "en-GB");
    // Never rounded up to the share that was missed.
    expect(far({ young: 60, mature: 43, strong: 397, mastered: 499 })).toBe(
      "At 30 min a day, this level takes longer than three years. By then about 89% of cards are Strong."
    );
    expect(far({ young: 0, mature: 0, strong: 0, mastered: 0 }, { level: null })).toBeNull();
  });

  it("names the share a level has already, not the one asked for", () => {
    const there = (share: number, of: Partial<GoalPlan["terms"]> = {}) =>
      thereText({ levels: { young: 1, mature: 2, strong: 37, mastered: 20 }, cards: 60, terms: { ...terms, level: "strong", levelShare: share, ...of } }, t, "en-GB");
    expect(there(0.5)).toBe("95% of cards are on this level already.");
    expect(there(0.95)).toBe("95% of cards are on this level already.");
    expect(there(0.5, { level: null })).toBeNull();
  });

  it("splits the cards into levels that add up to 100", () => {
    const shares = levelShares({ levels: { young: 1, mature: 1, strong: 1, mastered: 0 } }, t);
    expect(shares.map(({ name, percent }) => [name, percent])).toEqual([
      ["Young", 34],
      ["Mature", 33],
      ["Strong", 33],
    ]);
    expect(levelShares({ levels: { young: 0, mature: 0, strong: 0, mastered: 0 } }, t)).toEqual([]);
  });

  it("names mastered cards only once there are some", () => {
    const names = (mastered: number) => levelShares({ levels: { young: 10, mature: 20, strong: 400, mastered } }, t).map(({ name }) => name);
    expect(names(1)).toEqual(["Young", "Mature", "Strong"]);
    expect(names(80)).toEqual(["Young", "Mature", "Strong", "Mastered"]);
  });

  it("warns of a first day far longer than any before", () => {
    const today = { due: 10, late: 40, fresh: 5, minutes: 99 };
    const long = longToday({ ...plan(), today, averageMinutes: 29 }, { ...study, longestMinutes: 38 });
    expect(long).toEqual({ minutes: 99, late: 40, longest: 38, use: 40 });
    expect(longToday({ ...plan(), today: { ...today, minutes: 50 } }, { ...study, longestMinutes: 38 })).toBeNull();
    expect(longToday({ ...plan(), today: { ...today, minutes: 50 } }, { ...study, longestMinutes: null })).toBeNull();
    expect(longToday({ ...plan({ minutes: 45 }), today }, study)).toBeNull();
  });

  it("says what would work", async () => {
    const solved = await solveGoal(study, draftTerms(draft({ date: "2027-01-05", minutes: 5 })), { runs: 1 });
    const ways = solved && (await goalWays(study, solved, { runs: 1 }));
    if (!ways) throw new Error("no ways");
    const texts = wayTexts(ways, TODAY, t.goals, "en-GB").map(({ title, note }) => [plain(title), plain(note)]);
    expect(texts).toEqual([
      [`Up to ${ways.moreTime?.terms.minutes} min a day`, expect.stringMatching(/^All cards seen by \d+ Jan$/)],
      [expect.stringMatching(/^Move the date to \d+ \w+$/), "Still 5 min a day at most"],
      [`Learn the first ${ways.fewerCards?.cards} cards`, "By 5 Jan, 5 min a day at most"],
    ]);
  });

  it("says where the pace comes from", () => {
    expect(paceText({ secondsPerReview: 7.6 }, t.goals, "en")).toBe("Worked out from your pace of 8 s a card.");
    expect(paceText({ secondsPerReview: null }, t.goals, "en")).toBe("There are no timed reviews yet, so this assumes 6 s a card.");
  });

  it("names what keeps it from being planned", () => {
    expect(draftProblem(TODAY, draft())).toBeNull();
    expect(draftProblem(TODAY, draft({ date: TODAY }))).toBe("pastDate");
    expect(draftProblem(TODAY, draft({ studyDays: [] }))).toBe("noDays");
    // A level has no date to be wrong.
    expect(draftProblem(TODAY, draft({ by: "level", date: TODAY }))).toBeNull();
    expect(draftProblem(TODAY, draft({ by: "level", studyDays: [] }))).toBe("noWeekday");
  });

  it("says what is wrong with a plan that does not fit", () => {
    const short = plan({ date: "2026-12-30", minutes: 5 });
    const { title, text } = misfitText(short, TODAY, t.goals, "en");
    expect(title).toBe("Too much for 5 min a day");
    expect(plain(text)).toMatch(/^\d+ of 240 cards would still be unseen on Dec 30, and you would remember \d+%\.$/);
    expect(anywayText(short, t.goals)).toBe("You can still set the goal like this. Due cards always come first, and new cards wait.");
    expect(anywayText({ terms: { ...short.terms, fill: { ...DEFAULT_GOAL_FILL, order: ["due", "new", "late"] } } }, t.goals)).toBe(
      "You can still set the goal like this."
    );
    const few = plan({ date: "2026-12-30", fill: { ...DEFAULT_GOAL_FILL, newCards: 5 } });
    expect(misfitText(few, TODAY, t.goals, "en").title).toBe("Too few new cards a day");
  });
});
