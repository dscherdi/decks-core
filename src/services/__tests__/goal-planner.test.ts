import { getMaxIntervalDaysForProfile, getMinMinutesForProfile } from "../../algorithm/fsrs-weights";
import { FSRS } from "../../algorithm/fsrs";
import { FSRS7_DEFAULT_WEIGHTS, type Fsrs7MemoryState } from "../../algorithm/fsrs7";
import { fsrs7FromS90 } from "../../algorithm/fsrs7-memory";
import {
  dateAfter,
  daysBetween,
  goalBuffer,
  goalDays,
  goalPace,
  goalWays,
  lateBefore,
  lateDaysLeft,
  MAX_GOAL_DAYS,
  minutesOf,
  otherLimits,
  planGoal,
  solveGoal,
  weekdayOf,
  type GoalPlan,
  type GoalStudy,
} from "../goal-planner";
import { DEFAULT_GOAL_FILL, DEFAULT_LEVEL_SHARE, EVERY_WEEKDAY, type GoalFill, type GoalTerms } from "../study-goal";
import { DEFAULT_GRADE_SPLIT, fsrs6SimulationModel, fsrs7SimulationModel, type SimulationCard } from "../study-simulation";

const modelFor = (retention: number) =>
  fsrs7SimulationModel(FSRS7_DEFAULT_WEIGHTS, retention, getMinMinutesForProfile("STANDARD"), getMaxIntervalDaysForProfile("STANDARD"));
const model = modelFor(0.9);

const TUESDAY = "2026-12-22";
const WEEKDAYS = [1, 2, 3, 4, 5];

/** Cards learned over the last `span` days by someone studying Monday to Friday. */
function known(count: number, span: number): SimulationCard<Fsrs7MemoryState>[] {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const off = (day: number) => [0, 6].includes(weekdayOf(dateAfter(TUESDAY, day)));
  return Array.from({ length: count }, (_, i) => {
    let day = -Math.ceil(((i + 1) / count) * span);
    while (off(day)) day++;
    day = Math.min(day, -1);
    let grade = 3;
    let state = model.first(random() < 0.25 ? 1 : 3);
    let due = day + Math.max(1, Math.round(model.intervalMinutes(state, grade) / 1440));
    for (;;) {
      let at = due;
      while (off(at)) at++;
      if (at >= 0) break;
      grade = random() < model.recall(state, at - day) ? 3 : 1;
      state = model.step(state, grade, at - day, false);
      if (grade === 1) state = model.step(state, 3, 0.01, true);
      day = at;
      due = at + Math.max(1, Math.round(model.intervalMinutes(state, grade) / 1440));
    }
    return { state, lastReview: day, dueDay: due };
  });
}

function study(total: number, seen: number, span: number, more: Partial<GoalStudy> = {}): GoalStudy {
  return {
    today: TUESDAY,
    setOn: TUESDAY,
    now: 0.5,
    decks: [deckOf(known(seen, span), total - seen)],
    grades: DEFAULT_GRADE_SPLIT,
    secondsPerReview: 8,
    total,
    seen,
    learnedToday: 0,
    reviewedToday: [],
    usualMinutes: null,
    longestMinutes: null,
    newOrder: "note",
    ...more,
  };
}

function deckOf(cards: SimulationCard<Fsrs7MemoryState>[], unseen: number, by = model): GoalStudy["decks"][number] {
  return { deck: { model: by, cards, newPerDay: [], reviewLimit: Infinity, firstDayReviewLimit: Infinity }, unseen };
}

/** Well known cards that were due `ago` days ago. */
const overdue = (count: number, ago: number): SimulationCard<Fsrs7MemoryState>[] =>
  Array.from({ length: count }, () => ({ state: model.step(model.first(3), 3, 10, false), lastReview: -ago - 30, dueDay: -ago }));

/** Cards of a kind a plan's days hold, from their minutes. */
const count = (plan: GoalPlan, kind: "due" | "late" | "fresh", days: [number, number] = [0, Infinity]): number =>
  plan.load.slice(...days).reduce((sum, day) => sum + day[kind], 0) * 60 / (kind === "fresh" ? plan.secondsPerNewCard : plan.secondsPerReviewCard);

const terms = (targetDate: string, more: Partial<GoalTerms> = {}): GoalTerms => ({
  targetDate,
  studyDays: WEEKDAYS,
  minutes: null,
  cards: null,
  level: null,
  levelShare: DEFAULT_LEVEL_SHARE,
  fill: DEFAULT_GOAL_FILL,
  ...more,
});

const filled = (more: Partial<GoalFill>): GoalFill => ({ ...DEFAULT_GOAL_FILL, ...more });

describe("goal days", () => {
  it("counts calendar days across a clock change", () => {
    expect(daysBetween("2027-03-27", "2027-03-29")).toBe(2);
    expect(dateAfter("2026-12-31", 1)).toBe("2027-01-01");
    expect(weekdayOf(TUESDAY)).toBe(2);
  });

  it("keeps a tenth of the time free of new cards, a week at most", () => {
    expect([5, 24, 52, 300].map(goalBuffer)).toEqual([0, 2, 5, 7]);
    const { studied, newDays } = goalDays(terms("2027-02-12"), TUESDAY);
    expect(studied).toHaveLength(52);
    expect(studied.filter(Boolean)).toHaveLength(38);
    expect(newDays).toHaveLength(34);
  });

  it("uses the last days when nothing earlier is studied", () => {
    // Only Thursdays, and the one before the date falls into the slack.
    expect(goalDays({ ...terms("2027-01-01"), studyDays: [4] }, "2026-12-25").newDays).toEqual([6]);
  });

  it("has no pace without a study day before the date", () => {
    expect(goalPace({ ...terms("2026-12-24"), studyDays: [0] }, study(20, 0, 10))).toBe(0);
  });
});

describe("planGoal", () => {
  const analysis = study(480, 170, 45);

  it("spreads the unseen cards over the study days and remembers most of them", () => {
    const plan = planGoal(analysis, terms("2027-02-12"));
    expect(plan.newPerDay).toBe(10);
    expect(plan.seen).toBe(480);
    expect(plan.lastNewDate).toBe("2027-02-02");
    expect(Math.round((plan.remembered / plan.cards) * 100)).toBeGreaterThanOrEqual(92);
    expect(Math.round(plan.averageMinutes)).toBe(7);
    expect(plan.busiestMinutes).toBeGreaterThan(plan.averageMinutes);
    expect(plan.load).toHaveLength(52);
    // No new cards in the last days, and nothing at all at the weekend.
    expect(count(plan, "fresh", [43, 52])).toBe(0);
    expect(plan.load.map((day) => day.studied).slice(0, 7)).toEqual([true, true, true, true, false, false, true]);
    expect(plan.load.filter((day) => !day.studied).every((day) => minutesOf(day) === 0)).toBe(true);
  });

  it("plans up to three years ahead", () => {
    const plan = planGoal(study(300, 0, 10), terms(dateAfter(TUESDAY, MAX_GOAL_DAYS)), undefined, 1);
    expect([plan.days, plan.seen, plan.load.length]).toEqual([1096, 300, 1096]);
    expect(plan.remembered / plan.cards).toBeGreaterThan(0.85);
  });

  it("learns exactly the unseen cards across several decks", () => {
    const [{ deck }] = analysis.decks;
    const three = { ...analysis, decks: [201, 7, 102].map((unseen) => ({ deck: { ...deck, cards: [] }, unseen })), total: 310, seen: 0 };
    const plan = planGoal(three, terms("2027-02-12"), undefined, 1);
    expect(plan.seen).toBe(310);
    expect(Math.abs(count(plan, "fresh") - 310)).toBeLessThan(5);
  });

  it("keeps the day's pace after part of it was learned", () => {
    const begun = { ...analysis, seen: 176, learnedToday: 6, decks: [{ ...analysis.decks[0], unseen: 304 }] };
    expect(goalPace(terms("2027-02-12"), begun)).toBe(10);
    expect(planGoal(begun, terms("2027-02-12"), undefined, 1).seen).toBe(480);
  });

  it("plans only the first cards when asked to", () => {
    const plan = planGoal(analysis, terms("2027-02-12", { cards: 200 }), undefined, 1);
    expect([plan.cards, plan.seen, plan.newPerDay]).toEqual([200, 200, 1]);
  });

  it("counts the remembered cards by how long they stay", () => {
    const { levels, seen, remembered, cards } = planGoal(analysis, terms("2027-02-12"), undefined, 1);
    expect(levels.young + levels.mature + levels.strong + levels.mastered).toBeCloseTo(seen);
    expect(levels.mature).toBeGreaterThan(levels.young);
    expect(remembered).toBeLessThanOrEqual(cards);
  });

  it("averages the full days, not the one that only holds the rest", () => {
    const small = planGoal(study(75, 0, 10), terms("2027-02-12"), 29, 1);
    expect([small.lastNewDate, small.newPerDay, small.newOnAverage]).toEqual(["2026-12-24", 29, 29]);
  });

  it("still plans the reviews once every card is seen", () => {
    const plan = planGoal(study(170, 170, 45), terms("2027-02-12"), undefined, 1);
    expect([plan.newPerDay, plan.lastNewDate, plan.seen]).toEqual([0, null, 170]);
    expect(plan.averageMinutes).toBeGreaterThan(0);
  });
});

describe("solveGoal", () => {
  // Unseen cards only, on the quicker model: the search is what is tested here.
  const quick = fsrs6SimulationModel(new FSRS({ requestRetention: 0.9, profile: "STANDARD" }));
  const anatomy: GoalStudy = {
    ...study(200, 0, 20),
    decks: [{ deck: { model: quick, cards: [], newPerDay: [], reviewLimit: Infinity, firstDayReviewLimit: Infinity }, unseen: 200 }],
  };
  const tight = terms("2027-01-15", { minutes: 3 });

  it("fits without a time limit", async () => {
    const solved = await solveGoal(anatomy, terms("2027-01-15"));
    expect(solved?.fits).toBe(true);
    expect(solved?.plan.newPerDay).toBe(13);
    expect(solved?.plan.averageMinutes).toBeGreaterThan(3.5);
  });

  it("never plans a day beyond the limit, and says how many cards stay unseen", async () => {
    const solved = await solveGoal(anatomy, tight);
    if (!solved) throw new Error("no plan");
    expect(solved.fits).toBe(false);
    // A card begun within the time is finished.
    expect(solved.plan.busiestMinutes).toBeLessThan(4);
    expect(solved.plan.seen).toBeGreaterThan(0);
    expect(solved.plan.seen).toBeLessThan(200);
  });

  it("offers more time, a later date and fewer cards, each of which fits", async () => {
    const solved = await solveGoal(anatomy, tight);
    if (!solved) throw new Error("no plan");
    const ways = await goalWays(anatomy, solved);
    const minutes = ways?.moreTime?.terms.minutes ?? 0;
    expect(minutes % 5).toBe(0);
    expect(minutes).toBeGreaterThan(3);
    expect(ways?.automatic).toBeNull();
    expect(ways?.laterDate && ways.laterDate.days).toBeGreaterThan(24);
    expect(ways?.fewerCards && ways.fewerCards.terms.cards).toBeLessThan(200);
    for (const way of [ways?.moreTime, ways?.laterDate, ways?.fewerCards]) {
      if (!way) throw new Error("a way is missing");
      expect((await solveGoal(anatomy, way.terms))?.fits).toBe(true);
    }
  });

  it("learns nothing new when the reviews alone fill the time", async () => {
    const busy = { ...study(260, 200, 20), secondsPerReview: 20 };
    const solved = await solveGoal(busy, { ...tight, targetDate: "2027-01-05", minutes: 1 }, { runs: 1 });
    if (!solved) throw new Error("no plan");
    expect(solved.fits).toBe(false);
    expect(solved.plan.seen).toBe(200);
    expect((await goalWays(busy, solved, { runs: 1 }))?.fewerCards).toBeNull();
  });

  it("offers the automatic number when a fixed one is too small", async () => {
    const few = await solveGoal(anatomy, terms("2027-01-15", { fill: filled({ newCards: 5 }) }));
    if (!few) throw new Error("no plan");
    expect([few.fits, few.plan.newPerDay, few.plan.seen]).toEqual([false, 5, 90]);
    const ways = await goalWays(anatomy, few);
    expect(ways?.automatic).toMatchObject({ newPerDay: 13, seen: 200 });
    // There is no limit to raise.
    expect(ways?.moreTime).toBeNull();
    expect(ways?.fewerCards?.terms.cards).toBeLessThanOrEqual(90);
  });

  it("stops once a newer search has started", async () => {
    let asked = 0;
    expect(await solveGoal(anatomy, tight, { current: () => ++asked < 3 })).toBeNull();
    expect(asked).toBe(3);
  });
});

describe("late cards", () => {
  const behind = { ...study(300, 100, 20), decks: [deckOf([...known(60, 20), ...overdue(40, 15)], 200)] };
  const daily = (more: Partial<GoalTerms> = {}) => terms("2027-02-12", { studyDays: EVERY_WEEKDAY, ...more });

  it("calls a card late once a study day passed it by", () => {
    // On a Monday after a weekend off, what came due since Friday's study day is due today.
    expect(lateBefore(WEEKDAYS, "2026-12-28")).toBe(-2);
    expect(lateBefore(WEEKDAYS, TUESDAY)).toBe(0);
    expect(lateBefore([2], TUESDAY)).toBe(-6);
  });

  it("spreads them over two weeks from the day the goal was set", () => {
    expect(lateDaysLeft(daily(), TUESDAY, TUESDAY)).toBe(14);
    expect(lateDaysLeft(daily(), TUESDAY, dateAfter(TUESDAY, 13))).toBe(1);
    expect(lateDaysLeft(daily(), TUESDAY, dateAfter(TUESDAY, 20))).toBe(0);
    expect(lateDaysLeft(terms("2027-02-12"), TUESDAY, TUESDAY)).toBe(10);
    const plan = planGoal(behind, daily(), undefined, 1);
    expect(plan.today?.late).toBe(3);
    expect(plan.caughtUpDate).toBe(dateAfter(TUESDAY, 13));
  });

  it("takes them all on the first day when asked to, or spreads them until the date", () => {
    const once = planGoal(behind, daily({ fill: filled({ lateDays: 0 }) }), undefined, 1);
    expect(once.today?.late).toBe(40);
    expect(once.caughtUpDate).toBe(TUESDAY);
    const slow = planGoal(behind, daily({ fill: filled({ lateDays: null }) }), undefined, 1);
    expect(slow.today?.late).toBe(1);
    expect(daysBetween(TUESDAY, slow.caughtUpDate ?? TUESDAY)).toBeGreaterThan(30);
  });

  it("lets due cards come first when the time is short, and moves the rest on", () => {
    const short = planGoal(behind, daily({ minutes: 1 }), 5, 1);
    const free = planGoal(behind, daily(), 5, 1);
    expect(short.today).toMatchObject({ due: 5, late: 0, fresh: 0 });
    expect(free.today).toMatchObject({ due: 6, late: 3, fresh: 5 });
    expect(daysBetween(free.caughtUpDate ?? "", short.caughtUpDate ?? dateAfter(TUESDAY, 60))).toBeGreaterThan(0);
  });

  it("keeps the day's part while it is being studied", () => {
    const before = planGoal(behind, daily(), undefined, 1).today;
    if (!before) throw new Error("no part");
    const cards = behind.decks[0].deck.cards.map((card, index) => (index >= 60 && index < 62 ? { ...card, lastReview: 0.4, dueDay: 30 } : card));
    const after = planGoal({ ...behind, decks: [{ ...behind.decks[0], deck: { ...behind.decks[0].deck, cards } }], reviewedToday: [-15, -15] }, daily(), undefined, 1).today;
    expect(after).toMatchObject({ due: before.due, late: before.late - 2, fresh: before.fresh });
  });
});

describe("how the days are filled", () => {
  const two = { ...study(300, 0, 10), decks: [deckOf([], 200), deckOf([], 100)] };

  it("caps the due cards of a day", () => {
    const many = { ...study(200, 100, 10), decks: [deckOf(overdue(100, 0), 100)] };
    const plan = planGoal(many, terms("2027-02-12", { fill: filled({ dueCards: 20 }) }), undefined, 1);
    expect(plan.today?.due).toBe(20);
    expect(planGoal(many, terms("2027-02-12"), undefined, 1).today?.due).toBe(100);
  });

  it("puts new cards before late ones when the time is short", () => {
    const behind = { ...study(100, 60, 20), decks: [deckOf(overdue(60, 15), 40)] };
    const at = (order: GoalFill["order"]) => planGoal(behind, terms("2027-02-12", { minutes: 2, fill: filled({ lateDays: 0, order }) }), 5, 1).today;
    expect(at(["due", "late", "new"])).toMatchObject({ fresh: 0 });
    expect(at(["due", "new", "late"])).toMatchObject({ fresh: 5 });
  });

  it("sees the same cards whether decks go together or one after another", () => {
    const together = planGoal(two, terms("2027-02-12"), undefined, 1);
    const apart = planGoal(two, terms("2027-02-12", { fill: filled({ together: false }) }), undefined, 1);
    expect([together.seen, apart.seen]).toEqual([300, 300]);
    expect(together.lastNewDate).toBe(apart.lastNewDate);
  });
});

describe("a goal up to a level", () => {
  const anatomy = study(200, 40, 20);
  const upTo = (more: Partial<GoalTerms> = {}) => terms("2026-12-23", { level: "mature", minutes: 20, studyDays: EVERY_WEEKDAY, ...more });

  it("finds the day most cards are on the level", async () => {
    const solved = await solveGoal(anatomy, upTo(), { runs: 1 });
    if (!solved) throw new Error("no plan");
    const { plan } = solved;
    expect(solved.fits).toBe(true);
    expect(plan.days).toBeGreaterThan(21);
    expect(plan.terms.targetDate).toBe(dateAfter(TUESDAY, plan.days));
    expect(plan.levels.mature + plan.levels.strong).toBeGreaterThanOrEqual(200 * 0.9 - 1);
    expect(plan.busiestMinutes).toBeLessThan(21);
  });

  it("takes longer with less time, and for a higher level", async () => {
    const days = async (more: Partial<GoalTerms>) => (await solveGoal(anatomy, upTo(more), { runs: 1 }))?.plan.days ?? 0;
    const [ten, twenty, strong] = [await days({ minutes: 5 }), await days({}), await days({ level: "strong" })];
    expect(ten).toBeGreaterThan(twenty);
    expect(strong).toBeGreaterThan(twenty);
  });

  it("reaches mastered with cards known for long, and says so when three years are not enough", async () => {
    const plan = async (retention: number, stability: number) => {
      const state = fsrs7FromS90(stability, 5, FSRS7_DEFAULT_WEIGHTS);
      const cards = Array.from({ length: 100 }, (_, i) => ({ state, lastReview: -1 - i, dueDay: 20 + i }));
      return (await solveGoal({ ...study(100, 100, 0), decks: [deckOf(cards, 0, modelFor(retention))] }, upTo({ level: "mastered" }), { runs: 1 }))?.plan;
    };
    const [known, forgotten] = [await plan(0.95, 120), await plan(0.8, 3)];
    expect(known?.reached).toBe(true);
    expect(known?.levels.mastered).toBeGreaterThanOrEqual(100 * 0.9 - 1);
    expect(forgotten).toMatchObject({ reached: false, days: MAX_GOAL_DAYS });
  });

  it("goes by the days a card's last review saved until it is reviewed again", async () => {
    // A history replayed with other weights can hold these for months; the statistics still call them strong.
    const state = fsrs7FromS90(250, 5, FSRS7_DEFAULT_WEIGHTS);
    const cards = Array.from({ length: 100 }, (_, i) => ({ state, lastReview: -60, dueDay: 1 + (i % 30), stability: i === 0 ? 200 : 140 }));
    const old = { ...study(100, 100, 0), decks: [deckOf(cards, 0)] };
    const plan = (await solveGoal(old, upTo({ level: "mastered" }), { runs: 1 }))?.plan;
    expect(plan?.load.length).toBeGreaterThan(20);
    expect(plan?.reached).toBe(true);
    expect(planGoal(old, terms(TUESDAY)).levels).toMatchObject({ strong: 99, mastered: 1 });
  });

  it("takes longer for a larger share of the cards, whatever the decks' retention", async () => {
    const plan = async (levelShare: number, retention = 0.9) => {
      const decks = [deckOf(known(40, 20), 160, modelFor(retention))];
      return (await solveGoal({ ...anatomy, decks }, upTo({ levelShare }), { runs: 1 }))?.plan;
    };
    const [half, most, strict] = [await plan(0.5), await plan(0.9), await plan(0.5, 0.95)];
    expect(half?.days).toBeLessThan(most?.days ?? 0);
    for (const [found, share] of [[half, 0.5], [most, 0.9], [strict, 0.5]] as const) {
      expect(found?.reached).toBe(true);
      const held = (found?.levels.mature ?? 0) + (found?.levels.strong ?? 0) + (found?.levels.mastered ?? 0);
      expect(held).toBeGreaterThanOrEqual(200 * share - 1);
    }
  });

  it("asks no more of a few cards than of many: the runs' average, not a whole number of cards", async () => {
    for (const cards of [5, 7, 9, 12, 15]) {
      const plan = (await solveGoal(study(cards, 0, 0), upTo({ level: "strong", levelShare: 0.9, minutes: 5 })))?.plan;
      if (!plan) throw new Error("no plan");
      const share = (plan.levels.strong + plan.levels.mastered) / cards;
      expect([cards, plan.reached, share >= 0.9 - 1e-9]).toEqual([cards, true, true]);
      expect(plan.days).toBeLessThan(700);
    }
  });

  it("is hardly ever later with more time a day", async () => {
    const fresh = study(1080, 0, 20, { secondsPerReview: 6 });
    let sooner = Infinity;
    for (const minutes of [30, 45, 60]) {
      const plan = (await solveGoal(fresh, upTo({ minutes }), { runs: 1 }))?.plan;
      if (!plan) throw new Error("no plan");
      expect(plan.days).toBeLessThanOrEqual(sooner + 1);
      expect(plan.busiestMinutes).toBeLessThan(minutes + 1.5);
      sooner = Math.min(sooner, plan.days);
    }
    expect(sooner).toBeLessThan(55);
  });

  it("is over at once when the cards are there already", async () => {
    const there = { ...study(20, 20, 10), decks: [deckOf(known(20, 10).map((card) => ({ ...card, state: model.step(card.state, 4, 200, false), dueDay: 90, stability: 30 })), 0)] };
    const solved = await solveGoal(there, upTo(), { runs: 1 });
    expect(solved?.fits).toBe(true);
    expect(solved?.plan.load).toHaveLength(0);
  });

  it("compares with one shorter limit and two longer ones", () => {
    expect(otherLimits(30)).toEqual([20, 45, 60]);
    expect(otherLimits(5)).toEqual([10, 15, 20]);
    expect(otherLimits(120)).toEqual([90]);
  });
});
