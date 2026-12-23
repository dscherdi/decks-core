import { DEFAULT_DECK_PROFILE } from "../database/types";
import type { SessionOptions } from "../services/Scheduler";

/** Which cards one session studies. */
export type SessionCards = NonNullable<SessionOptions["cards"]>;

/** Late, due-today and new cards a deck or group holds now. */
export interface SessionCardCounts {
  late: number;
  today: number;
  fresh: number;
}

/** Cards of each kind a session takes at most. */
export type SessionNumbers = Required<Pick<SessionOptions, "newCards" | "dueCards" | "lateCards">>;

/** Cards each choice would bring, within the session's numbers. */
export function choiceCounts(choice: SessionCardCounts, { newCards, dueCards, lateCards }: SessionNumbers): Record<SessionCards, number> {
  const late = Math.min(choice.late, lateCards);
  const today = Math.min(choice.today, dueCards);
  const fresh = Math.min(choice.fresh, newCards);
  return { all: late + today + fresh, late, today, new: fresh };
}

/** What today still offers, and the daily limits the decks share; null where they share none. */
export interface SessionLimits {
  newOffer: number;
  reviewOffer: number;
  newPerDay: number | null;
  reviewsPerDay: number | null;
}

/** The numbers a session's options start from: the shared limits, or the default profile's, today's due cards before late ones. */
export function sessionStart(choice: SessionCardCounts & SessionLimits): SessionNumbers {
  const { newCardsPerDay, reviewCardsPerDay } = DEFAULT_DECK_PROFILE;
  const each = choice.reviewsPerDay ?? reviewCardsPerDay;
  const offer = Math.min(choice.reviewOffer, choice.reviewsPerDay ?? Infinity);
  const dueCards = Math.min(choice.today, each, offer);
  return {
    newCards: Math.min(choice.newOffer, choice.newPerDay ?? newCardsPerDay),
    dueCards,
    lateCards: Math.min(choice.late, each, offer - dueCards),
  };
}

/** The kinds of cards a choice brings. */
export function choiceServes(cards: SessionCards): Record<keyof SessionNumbers, boolean> {
  return {
    newCards: cards === "all" || cards === "new",
    dueCards: cards === "all" || cards === "today",
    lateCards: cards === "all" || cards === "late",
  };
}

/** Today's due cards apart from the late ones; today's are served first, so they take the offer before late cards do. */
export function splitDue(offeredDue: number, rawDue: number, late: number): { today: number; late: number } {
  const today = Math.min(Math.max(0, rawDue - late), offeredDue);
  return { today, late: offeredDue - today };
}

/** How far one press on a number's − or + goes. */
export const SESSION_STEPS: Readonly<Record<keyof SessionNumbers, number>> = { newCards: 5, dueCards: 10, lateCards: 10 };

const LENGTHS = [10, 15, 20, 25, 30, 45, 60, 90];

/** The minutes a session can be set to, its present ones among them. */
export function lengthChoices(current: number): number[] {
  return [...new Set([...LENGTHS, current])].sort((a, b) => a - b);
}

/** The number typed, whatever separates its thousands; null without a digit. */
export function typedNumber(text: string): number | null {
  // Arabic and Persian digits, which `\d` leaves out.
  const latin = text.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => String((digit.codePointAt(0) ?? 0) & 15));
  const digits = latin.replace(/\D/g, "");
  return digits === "" ? null : Number(digits);
}
