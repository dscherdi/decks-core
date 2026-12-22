import type { PdfDoc } from "../../pdf/pdf";
import {
  addReading, cardsCredits, creditDays, freeCreditsLow, isShortOf, lectureCredits, lecturesFor,
  pagesCovered, pdfReading, photoReading, questionCredits, textReading, topicCredits,
  type CreditEstimates, type CreditGrant,
} from "../credits";

const estimates: CreditEstimates = { read_page: 0.3, cards_page: 0.85, question: 0.75 };
const prose = "The membrane separates the inside of the cell from the outside and lets some molecules pass. ".repeat(20);

function docOf(pages: string[]): PdfDoc {
  return {
    numPages: pages.length,
    getPage: async (n: number) => ({ getTextContent: async () => ({ items: [{ str: pages[n - 1] }] }) }),
  } as unknown as PdfDoc;
}

describe("credit estimates", () => {
  it("puts a 20-page scanned lecture at about 23 credits and 20 questions at 15", () => {
    expect(lectureCredits(estimates)).toBe(23);
    expect(questionCredits(estimates, 20)).toBe(15);
  });

  it("charges reading only for pages with no usable text and no kept transcription", async () => {
    const doc = docOf([prose, "", "", prose]);
    const size = await pdfReading(doc, [1, 2, 3, 4], "auto", new Map([[3, "kept text"]]));
    expect(size.pages).toBe(4);
    expect(size.toRead).toBe(1);
    expect((await pdfReading(doc, [1, 2], "ocr", new Map())).toRead).toBe(2);
    expect((await pdfReading(doc, [1, 2], "text", new Map())).toRead).toBe(0);
  });

  it("grows with the amount and never shows nothing", () => {
    const size = addReading(photoReading(4), textReading(prose));
    expect(cardsCredits(estimates, size, "fewer")).toBeLessThan(cardsCredits(estimates, size, "more"));
    expect(cardsCredits(estimates, textReading("a"))).toBe(1);
    expect(topicCredits(estimates, "standard")).toBe(3);
  });

  it("says how many pages a short balance covers", () => {
    const lecture = { chars: 36_000, pages: 20, toRead: 20 };
    expect(pagesCovered(estimates, lecture, "standard", 8)).toBe(6);
    expect(pagesCovered(estimates, lecture, "standard", 500)).toBe(20);
    expect(pagesCovered(estimates, textReading(prose), "standard", 8)).toBe(0);
  });

  it("starts a run when the balance is only just under the estimate", () => {
    expect(isShortOf(23, 21)).toBe(false);
    expect(isShortOf(23, 8)).toBe(true);
  });

  it("explains a balance in lectures", () => {
    expect(lecturesFor(estimates, 1100)).toBe(45);
    expect(lecturesFor(estimates, 2400)).toBe(100);
    expect(lecturesFor(estimates, 100)).toBe(4);
    expect(lecturesFor(estimates, 8)).toBe(0);
  });

  it("offers packs only to an account that never bought one", () => {
    expect(freeCreditsLow(estimates, { balance: 8, free: 8, paid: 0 })).toBe(true);
    expect(freeCreditsLow(estimates, { balance: 100, free: 100, paid: 0 })).toBe(false);
    expect(freeCreditsLow(estimates, { balance: 8, free: 0, paid: 8 })).toBe(false);
  });
});

describe("creditDays", () => {
  const grant = (over: Partial<CreditGrant>): CreditGrant => ({
    source: "apple", product_id: null, credits: 1100, created_at: "2026-12-18T09:00:00Z", refunded_at: null, clawed_back: 0, ...over,
  });

  it("groups by day, newest first, and puts a refund on its own day", () => {
    const days = creditDays({
      credits: { balance: 0, free: 0, paid: 0 },
      spent: [
        { day: "2026-12-20", kind: "cards", credits: 14, requests: 9 },
        { day: "2026-12-20", kind: "other", credits: 0, requests: 1 },
      ],
      grants: [grant({ refunded_at: "2026-12-21T10:00:00Z", clawed_back: 1100 })],
    });
    expect(days.map((d) => d.day)).toEqual(["2026-12-21", "2026-12-20", "2026-12-18"]);
    expect(days[0].grants[0].refunded_at).not.toBeNull();
    expect(days[1].spent).toHaveLength(1);
    expect(days[2].grants[0].refunded_at).toBeNull();
  });
});
