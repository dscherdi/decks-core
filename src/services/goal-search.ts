import {
  goalWays,
  otherLimits,
  solveGoal,
  type GoalPlan,
  type GoalStudy,
  type GoalWays,
  type SolvedGoal,
  type SolveOptions,
} from "./goal-planner";
import { fillText, type GoalTerms } from "./study-goal";

/** Waits for the learner to finish picking days or a date before working the plan out. */
const SETTLE_MS = 150;

/** A level's plan with another limit a day; null where the level stays out of reach. */
export interface OtherLimit {
  minutes: number;
  plan: GoalPlan | null;
}

export interface GoalSearchState {
  solved: SolvedGoal | null;
  /** Changes that would make the goal fit; null while they are being worked out or not needed. */
  ways: GoalWays | null;
  /** The same level with other limits a day; null while they are being worked out or not needed. */
  others: readonly OtherLimit[] | null;
  failed: boolean;
}

const NOTHING: GoalSearchState = { solved: null, ways: null, others: null, failed: false };

/** Works out the plan for the terms on screen, dropping the search whenever they change. */
export class GoalSearch {
  private state = NOTHING;
  private run = 0;
  /** A plan known already, from the change that was offered. */
  private known: GoalPlan | null = null;

  constructor(private readonly show: (state: GoalSearchState) => void) {}

  private set(change: Partial<GoalSearchState>): void {
    this.state = { ...this.state, ...change };
    this.show(this.state);
  }

  /** Shows an offered change's plan at once; the terms that follow need no search. */
  take(plan: GoalPlan): void {
    this.run++;
    this.known = plan;
    this.set({ solved: { plan, fits: true }, ways: null });
  }

  async solve(study: GoalStudy, terms: GoalTerms): Promise<void> {
    const run = ++this.run;
    const options = { current: () => run === this.run };
    const known = this.known && sameTerms(this.known.terms, terms);
    if (this.state.failed) this.set({ failed: false });
    if (!known) {
      this.known = null;
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    }
    if (!options.current()) return;
    try {
      const solved = known ? this.state.solved : await solveGoal(study, terms, options);
      if (!solved) return;
      if (!known) this.set({ solved, ways: null });
      if (terms.level !== null) {
        const limits = await this.withOtherLimits(study, terms, solved, options);
        if (limits) this.set(limits);
        return;
      }
      if (this.state.others) this.set({ others: null });
      if (solved.fits) return;
      const ways = await goalWays(study, solved, options);
      if (ways) this.set({ ways });
    } catch {
      if (options.current()) this.fail();
    }
  }

  /** The level with other limits; a plan within a shorter limit also counts for the longer ones, this goal's own included. */
  private async withOtherLimits(
    study: GoalStudy,
    terms: GoalTerms,
    own: SolvedGoal,
    options: SolveOptions
  ): Promise<Pick<GoalSearchState, "solved" | "others"> | null> {
    const others: OtherLimit[] = [];
    if (terms.minutes === null) return { solved: own, others };
    let solved = own;
    let soonest: GoalPlan | null = null;
    for (const minutes of [...otherLimits(terms.minutes), terms.minutes].sort((a, b) => a - b)) {
      const found = minutes === terms.minutes ? own : await solveGoal(study, { ...terms, minutes }, options);
      if (!found) return null;
      const shorter: GoalPlan | null = soonest && (!found.fits || soonest.days < found.plan.days) ? soonest : null;
      const best: SolvedGoal = shorter ? { plan: { ...shorter, terms: { ...shorter.terms, minutes } }, fits: true } : found;
      if (best.fits) soonest = best.plan;
      if (minutes === terms.minutes) solved = best;
      else others.push({ minutes, plan: best.fits ? best.plan : null });
    }
    return { solved, others };
  }

  fail(): void {
    this.set({ failed: true });
  }

  stop(): void {
    this.run++;
  }

  /** Forgets everything found, for a goal on other cards. */
  reset(): void {
    this.stop();
    this.known = null;
    this.set(NOTHING);
  }
}

/** Whether two sets of terms ask for the same plan; a level's date is worked out, not asked for. */
export function sameTerms(a: GoalTerms, b: GoalTerms): boolean {
  return (
    a.level === b.level &&
    (a.level !== null ? a.levelShare === b.levelShare : a.targetDate === b.targetDate) &&
    a.minutes === b.minutes &&
    a.cards === b.cards &&
    a.studyDays.length === b.studyDays.length &&
    a.studyDays.every((day, i) => day === b.studyDays[i]) &&
    fillText(a.fill) === fillText(b.fill)
  );
}
