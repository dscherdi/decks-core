import type { SessionOptions } from "../services/Scheduler";

/** Which cards one session studies. */
export type SessionCards = NonNullable<SessionOptions["cards"]>;

/** Late, due-today and new cards a deck or group holds now. */
export interface SessionCardCounts {
  late: number;
  today: number;
  fresh: number;
}

/** Cards each choice would bring, within the session's numbers. */
export function choiceCounts(choice: SessionCardCounts, newCards: number, reviews: number): Record<SessionCards, number> {
  const late = Math.min(choice.late, reviews);
  const today = Math.min(choice.today, reviews);
  const fresh = Math.min(choice.fresh, newCards);
  return { all: Math.min(choice.late + choice.today, reviews) + fresh, late, today, new: fresh };
}

/** Late or today's cards bring in no new cards, and new cards alone take no reviews. */
export function choiceServes(cards: SessionCards): { fresh: boolean; reviews: boolean } {
  return { fresh: cards === "all" || cards === "new", reviews: cards !== "new" };
}

/** Today's due cards apart from the late ones; today's are served first, so they take the offer before late cards do. */
export function splitDue(offeredDue: number, rawDue: number, late: number): { today: number; late: number } {
  const today = Math.min(Math.max(0, rawDue - late), offeredDue);
  return { today, late: offeredDue - today };
}
