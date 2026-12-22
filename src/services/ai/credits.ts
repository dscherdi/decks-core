import type { AiNotebookAmount } from "../../database/types";
import { extractPageText, pageTextUsable, type PdfDoc, type PdfParseMode } from "../pdf/pdf";

/** An account's credits, as the backend reports them. */
export interface CreditBalance {
  balance: number;
  free: number;
  paid: number;
}

/** What a unit of work usually takes, in credits, as the backend reports it. */
export interface CreditEstimates {
  /** One PDF page or photo transcribed. */
  read_page: number;
  /** Cards from one page of text. */
  cards_page: number;
  /** One exam question. */
  question: number;
}

export type CreditSpendKind = "cards" | "exam" | "pages" | "chat" | "other";

export interface CreditSpend {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  kind: CreditSpendKind;
  credits: number;
  requests: number;
}

export interface CreditGrant {
  source: "apple" | "google" | "web" | "free" | "admin";
  product_id: string | null;
  credits: number;
  created_at: string;
  refunded_at: string | null;
  clawed_back: number;
}

export interface CreditHistory {
  credits: CreditBalance;
  spent: CreditSpend[];
  grants: CreditGrant[];
}

/** How much a run has to read: its text, and the pages that must be transcribed first. */
export interface ReadingSize {
  chars: number;
  pages: number;
  toRead: number;
}

export const NOTHING_TO_READ: ReadingSize = { chars: 0, pages: 0, toRead: 0 };

/** The page the estimates were measured on. */
const PAGE_CHARS = 1800;
/** A run from a topic alone writes about as many cards as this many pages give. */
const TOPIC_PAGES = 4;
/** Reading a source costs the same whatever the number of cards written from it. */
const AMOUNT_FACTOR: Record<AiNotebookAmount, number> = { fewer: 0.65, standard: 1, more: 1.45 };
const IDEA_PAGES = 0.5;
const LECTURE: ReadingSize = { chars: 20 * PAGE_CHARS, pages: 20, toRead: 20 };
/** An estimate is rough, so a balance just under it still starts. */
const SHORT_BELOW = 0.9;

export function addReading(a: ReadingSize, b: ReadingSize): ReadingSize {
  return { chars: a.chars + b.chars, pages: a.pages + b.pages, toRead: a.toRead + b.toRead };
}

export function textReading(text: string): ReadingSize {
  return { chars: text.trim().length, pages: 0, toRead: 0 };
}

export function photoReading(photos: number): ReadingSize {
  return { chars: photos * PAGE_CHARS, pages: photos, toRead: photos };
}

/** What the given PDF pages come to; `kept` holds the pages already transcribed on this device. */
export async function pdfReading(
  doc: PdfDoc,
  pages: readonly number[],
  mode: PdfParseMode,
  kept: ReadonlyMap<number, string>,
): Promise<ReadingSize> {
  const size: ReadingSize = { chars: 0, pages: pages.length, toRead: 0 };
  for (const page of pages) {
    const transcribed = kept.get(page);
    if (transcribed !== undefined) {
      size.chars += transcribed.length;
      continue;
    }
    const layer = mode === "ocr" ? "" : await extractPageText(doc, page);
    if (mode === "text" || (mode === "auto" && pageTextUsable(layer))) {
      size.chars += layer.length;
    } else {
      size.toRead += 1;
      size.chars += Math.max(layer.length, PAGE_CHARS);
    }
  }
  return size;
}

function whole(credits: number): number {
  return Math.max(1, Math.round(credits));
}

function cardsCost(estimates: CreditEstimates, size: ReadingSize, amount: AiNotebookAmount): number {
  return size.toRead * estimates.read_page + (size.chars / PAGE_CHARS) * estimates.cards_page * AMOUNT_FACTOR[amount];
}

/** Credits a run of flashcards usually takes. */
export function cardsCredits(
  estimates: CreditEstimates,
  size: ReadingSize,
  amount: AiNotebookAmount = "standard",
): number {
  return whole(cardsCost(estimates, size, amount));
}

export function topicCredits(estimates: CreditEstimates, amount: AiNotebookAmount): number {
  return cardsCredits(estimates, { chars: TOPIC_PAGES * PAGE_CHARS, pages: 0, toRead: 0 }, amount);
}

export function ideaCredits(estimates: CreditEstimates, ideas: number): number {
  return whole(ideas * IDEA_PAGES * estimates.cards_page);
}

/** Credits a run of exam questions usually takes. */
export function questionCredits(estimates: CreditEstimates, questions: number, toRead = 0): number {
  return whole(questions * estimates.question + toRead * estimates.read_page);
}

export function isShortOf(need: number, have: number): boolean {
  return have < need * SHORT_BELOW;
}

/** How many of a source's pages the credits cover; 0 when the source has no pages to choose from. */
export function pagesCovered(
  estimates: CreditEstimates,
  size: ReadingSize,
  amount: AiNotebookAmount,
  credits: number,
): number {
  if (size.pages === 0) return 0;
  const perPage = cardsCost(estimates, size, amount) / size.pages;
  return perPage > 0 ? Math.min(size.pages, Math.floor(credits / perPage)) : size.pages;
}

/** Credits a 20-page lecture usually takes, the unit a balance is explained in. */
export function lectureCredits(estimates: CreditEstimates): number {
  return cardsCredits(estimates, LECTURE);
}

/** A balance as lectures, rounded down so it reads as an estimate and never promises more: 45, not 49. */
export function lecturesFor(estimates: CreditEstimates, credits: number): number {
  const exact = credits / lectureCredits(estimates);
  return exact >= 20 ? Math.floor(exact / 5) * 5 : Math.floor(exact);
}

/** Free credits are nearly gone and no pack was bought: too few for another lecture. */
export function freeCreditsLow(estimates: CreditEstimates, credits: CreditBalance): boolean {
  return credits.paid <= 0 && credits.balance < lectureCredits(estimates);
}

export interface CreditDay {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  spent: CreditSpend[];
  grants: CreditGrant[];
}

/** The history grouped by day, newest first; a refund stands on the day it was made. */
export function creditDays(history: CreditHistory): CreditDay[] {
  const days = new Map<string, CreditDay>();
  const of = (day: string): CreditDay => {
    const found = days.get(day) ?? { day, spent: [], grants: [] };
    days.set(day, found);
    return found;
  };
  for (const spend of history.spent) if (spend.credits > 0) of(spend.day).spent.push(spend);
  for (const grant of history.grants) {
    of(grant.created_at.slice(0, 10)).grants.push({ ...grant, refunded_at: null });
    if (grant.refunded_at) of(grant.refunded_at.slice(0, 10)).grants.push(grant);
  }
  return [...days.values()].sort((a, b) => b.day.localeCompare(a.day));
}
