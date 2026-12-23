import { goalWays, leastGoalMinutes, solveGoal, type GoalPlan, type GoalStudy, type GoalWays, type SolvedGoal } from "./goal-planner";
import type { GoalTerms } from "./study-goal";

/** Waits for the learner to finish picking days or a date before working the plan out. */
const SETTLE_MS = 150;

export interface GoalSearchState {
  solved: SolvedGoal | null;
  /** Changes that would make the goal fit; null while they are being worked out or not needed. */
  ways: GoalWays | null;
  failed: boolean;
}

/** Works out the plan for the terms on screen, dropping the search whenever they change. */
export class GoalSearch {
  private state: GoalSearchState = { solved: null, ways: null, failed: false };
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
    this.set({ solved: { plan, full: plan, fits: true, least: this.state.solved?.least ?? 1 }, ways: null });
  }

  async solve(study: GoalStudy, terms: GoalTerms): Promise<void> {
    const run = ++this.run;
    const options = { current: () => run === this.run };
    if (this.known && sameTerms(this.known.terms, terms)) return this.showLeast(study, this.known, options);
    this.known = null;
    if (this.state.failed) this.set({ failed: false });
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    if (!options.current()) return;
    try {
      const solved = await solveGoal(study, terms, options);
      if (!solved) return;
      this.set({ solved, ways: null });
      // Below the least time no change of date or cards is offered, only a longer time.
      if (solved.fits || (terms.minutes !== null && terms.minutes < solved.least)) return;
      const ways = await goalWays(study, solved, options);
      if (ways) this.set({ ways });
    } catch {
      if (options.current()) this.fail();
    }
  }

  /** The least time a day belongs to the date and the days, so a taken change needs its own. */
  private async showLeast(study: GoalStudy, plan: GoalPlan, options: { current: () => boolean }): Promise<void> {
    try {
      const least = await leastGoalMinutes(study, plan, options);
      if (least !== null && this.state.solved) this.set({ solved: { ...this.state.solved, least } });
    } catch (error) {
      console.debug("Could not work out the least time a day:", error);
    }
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
    this.set({ solved: null, ways: null, failed: false });
  }
}

export function sameTerms(a: GoalTerms, b: GoalTerms): boolean {
  return (
    a.targetDate === b.targetDate &&
    a.minutes === b.minutes &&
    a.cards === b.cards &&
    a.studyDays.length === b.studyDays.length &&
    a.studyDays.every((day, i) => day === b.studyDays[i])
  );
}
