import type { DayKind, GoalFill, GoalLevel, GoalTerms } from "./study-goal";
import { byDue, DeckRun, deckRandom, isFsrs7Deck, type AnySimulationDeck, type CardTimes, type GradeSplit, type SimulatedCard } from "./study-simulation";
import { MATURITY_LEVEL_DAYS } from "../database/types";

/** Cards of each kind. */
export interface DayCards {
  due: number;
  late: number;
  fresh: number;
}

export const NO_CARDS: DayCards = { due: 0, late: 0, fresh: 0 };

/** What a study day asks for, before the time it may take. */
export interface DayRules {
  fill: Pick<GoalFill, "dueCards">;
  /** Study days left to spread the late cards over, today included; 0 once that is over. */
  lateDays: number;
  /** New cards the whole day brings. */
  pace: number;
}

/** What is left to do on a day, out of the cards that are open and beside those already done on it. */
export function wantedToday(open: DayCards, done: DayCards, { fill, lateDays, pace }: DayRules): DayCards {
  const room = Math.max(0, (fill.dueCards ?? Infinity) - done.due);
  const due = Math.min(open.due, room);
  // Past their time, late cards take the room the day's due ones leave.
  const late =
    lateDays > 0
      ? Math.max(0, Math.ceil((open.late + done.late) / lateDays) - done.late)
      : Math.min(open.late, Math.max(0, room - due - done.late));
  return { due, late: Math.min(open.late, late), fresh: Math.min(open.fresh, Math.max(0, pace - done.fresh)) };
}

const KIND_KEYS: Record<DayKind, keyof DayCards> = { due: "due", late: "late", new: "fresh" };

/** As many of the wanted cards as the seconds left allow, in the order the day takes its kinds. */
export function withinSeconds(
  wanted: DayCards,
  order: readonly DayKind[],
  seconds: { review: number; fresh: number },
  left: number
): DayCards {
  if (!Number.isFinite(left)) return wanted;
  const out = { ...NO_CARDS };
  let rest = Math.max(0, left);
  for (const kind of order) {
    const key = KIND_KEYS[kind];
    const each = kind === "new" ? seconds.fresh : seconds.review;
    out[key] = Math.min(wanted[key], Math.floor(rest / each + 1e-9));
    rest -= out[key] * each;
    // What comes first also waits first: nothing overtakes a kind that did not fit.
    if (out[key] < wanted[key]) break;
  }
  return out;
}

/** The levels above "young", which a plan counts its cards by. */
const COUNTED = [MATURITY_LEVEL_DAYS.mature, MATURITY_LEVEL_DAYS.strong, MATURITY_LEVEL_DAYS.mastered] as const;

export interface GoalRunSetup {
  decks: readonly { deck: AnySimulationDeck; unseen: number }[];
  grades: GradeSplit;
  terms: Pick<GoalTerms, "fill" | "level">;
  /** Days the run can reach at most. */
  horizon: number;
  /** New cards the goal still needs. */
  left: number;
  /** Cards due before this day (0 or earlier) are late when the run starts. */
  lateBefore: number;
  /** What was done today already. */
  done: DayCards;
  /** Answers a study day has time for; Infinity without a limit. */
  answers: number;
  studied: (day: number) => boolean;
  /** Study days left for the late cards on a day. */
  lateDays: (day: number) => number;
  pace: (day: number, left: number) => number;
}

/** One simulated day: the cards by kind, and the answers they took. */
export interface GoalRunDay {
  cards: DayCards;
  answers: DayCards;
  /** Late cards from before the goal that still wait, and new cards still unseen. */
  lateLeft: number;
  unseen: number;
}

/** Answers a card is taken to need where today has been studied already. */
const REVIEW_ANSWERS = 1.2;
const FRESH_ANSWERS = 2;

interface Waiting {
  card: CardTimes;
  deck: number;
  /** Was late before the goal began. */
  old: boolean;
  review: (day: number) => number;
}

/** A deck's run without the model its cards remember by. */
type RunningDeck = Pick<DeckRun<never>, "held" | "learn" | "holding" | "remembered"> & { readonly cards: readonly CardTimes[] };

/** A goal's cards followed day by day, all decks under one time limit. */
export class GoalRun {
  private readonly decks: { run: RunningDeck; arrive: (day: number) => Waiting[]; unseen: number; given: number }[];
  /** Came due since the last study day. */
  private due: Waiting[] = [];
  private late: Waiting[] = [];
  /** Due today and left over, so late from tomorrow on. */
  private overflow: Waiting[] = [];
  private lateLeft = 0;
  private left: number;

  constructor(
    private readonly setup: GoalRunSetup,
    seed: number
  ) {
    const { terms } = setup;
    const heldDays = terms.level ? MATURITY_LEVEL_DAYS[terms.level] : undefined;
    this.left = setup.left;
    this.decks = setup.decks.map(({ deck, unseen }, index) => {
      const options = { split: setup.grades, days: setup.horizon, random: deckRandom(seed, 0, index), heldDays };
      const follow = <S>(run: DeckRun<S>) => {
        const waiting = (card: SimulatedCard<S>): Waiting => ({ card, deck: index, old: false, review: (day) => run.review(card, day) });
        for (const entry of run.takeOverdue().map(waiting)) {
          entry.old = entry.card.dueDay < setup.lateBefore;
          (entry.old ? this.late : this.due).push(entry);
        }
        return { run, arrive: (day: number) => run.arrive(day).map(waiting), unseen, given: 0 };
      };
      return isFsrs7Deck(deck) ? follow(new DeckRun(deck.model, deck.cards, options)) : follow(new DeckRun(deck.model, deck.cards, options));
    });
    this.lateLeft = this.late.length;
  }

  /** Cards on the level the goal is for. */
  get held(): number {
    return this.decks.reduce((sum, { run }) => sum + run.held, 0);
  }

  day(day: number): GoalRunDay {
    const { setup } = this;
    const out: GoalRunDay = { cards: { ...NO_CARDS }, answers: { ...NO_CARDS }, lateLeft: this.lateLeft, unseen: this.left };
    for (const deck of this.decks) this.due.push(...deck.arrive(day));
    if (!setup.studied(day)) return out;

    const done = day === 0 ? setup.done : NO_CARDS;
    const { fill } = setup.terms;
    const pace = setup.pace(day, this.left + done.fresh);
    const wanted = wantedToday(
      { due: this.due.length, late: this.late.length, fresh: this.left },
      done,
      { fill, lateDays: setup.lateDays(day), pace }
    );
    const spent = (done.due + done.late) * REVIEW_ANSWERS + done.fresh * FRESH_ANSWERS;
    let left = setup.answers - spent;
    const reviewed = (queue: Waiting[], count: number): Waiting[] => {
      if (count < queue.length || Number.isFinite(left)) this.sort(queue);
      let taken = 0;
      for (; taken < count && left > 0; taken++) {
        const entry = queue[taken];
        const answers = entry.review(day);
        const kind = entry.old ? "late" : "due";
        out.cards[kind]++;
        out.answers[kind] += answers;
        if (entry.old) this.lateLeft--;
        left -= answers;
      }
      return queue.slice(taken);
    };
    for (const kind of fill.order) {
      if (kind === "due") {
        this.overflow = reviewed(this.due, wanted.due);
        this.due = [];
      } else if (kind === "late") this.late = reviewed(this.late, wanted.late);
      else {
        for (let n = 0; n < wanted.fresh && left > 0; n++) {
          const answers = this.learn(day);
          if (answers === 0) break;
          out.cards.fresh++;
          out.answers.fresh += answers;
          left -= answers;
        }
      }
    }
    this.late.push(...this.overflow);
    this.overflow = [];
    out.lateLeft = this.lateLeft;
    out.unseen = this.left;
    return out;
  }

  /** Oldest first; deck after deck when each is to be finished before the next. */
  private sort(queue: Waiting[]): void {
    const { together } = this.setup.terms.fill;
    queue.sort((a, b) => (together ? 0 : a.deck - b.deck) || byDue(a.card, b.card));
  }

  /** Learns the next new card: from the deck furthest behind, or from the first that has any. */
  private learn(day: number): number {
    const { together } = this.setup.terms.fill;
    const next = nextDeck(this.decks, together);
    if (next === null || this.left <= 0) return 0;
    this.decks[next].given++;
    this.left--;
    return this.decks[next].run.learn(day);
  }

  /** How the cards stand on `day`: remembered ones, those seen, and how many of them are at least on each level. */
  standing(day: number): { remembered: number; seen: number; mature: number; strong: number; mastered: number } {
    const out = { remembered: 0, seen: 0, mature: 0, strong: 0, mastered: 0 };
    for (const { run } of this.decks) {
      const [mature, strong, mastered] = run.holding(COUNTED);
      out.remembered += run.remembered(day);
      out.seen += run.cards.length;
      out.mature += mature;
      out.strong += strong;
      out.mastered += mastered;
    }
    return out;
  }
}

/** The deck the next new card comes from; null when none has any left. */
export function nextDeck(decks: readonly { unseen: number; given: number }[], together: boolean): number | null {
  let next: number | null = null;
  let furthest = Infinity;
  for (let i = 0; i < decks.length; i++) {
    const { unseen, given } = decks[i];
    if (given >= unseen) continue;
    if (!together) return i;
    const progress = (given + 0.5) / unseen;
    if (progress < furthest) {
      furthest = progress;
      next = i;
    }
  }
  return next;
}

/** The days a level stands for. */
export function levelDays(level: GoalLevel): number {
  return MATURITY_LEVEL_DAYS[level];
}
