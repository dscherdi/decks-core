import { goalWays, solveGoal, type GoalPlan, type GoalStudy, type GoalWays, type SolvedGoal } from "./goal-planner";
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
    this.set({ solved: { plan, full: plan, fits: true }, ways: null });
  }

  async solve(study: GoalStudy, terms: GoalTerms): Promise<void> {
    if (this.known && sameTerms(this.known.terms, terms)) return;
    this.known = null;
    const run = ++this.run;
    const options = { current: () => run === this.run };
    if (this.state.failed) this.set({ failed: false });
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    if (!options.current()) return;
    try {
      const solved = await solveGoal(study, terms, options);
      if (!solved) return;
      this.set({ solved, ways: null });
      if (solved.fits) return;
      const ways = await goalWays(study, solved, options);
      if (ways) this.set({ ways });
    } catch {
      if (options.current()) this.fail();
    }
  }

  fail(): void {
    this.set({ failed: true });
  }

  stop(): void {
    this.run++;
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
