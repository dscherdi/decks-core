import type { PdfDoc, PdfPage } from "../../pdf/pdf";
import {
  PAGE_IMAGE_MAX_CHARS,
  PAGE_IMAGE_MIN_PATHS,
  pageDrawing,
  pdfPageImager,
  wantsPageImage,
  type PdfDrawingOps,
} from "../page-images";

const OPS: PdfDrawingOps = { constructPath: 91, paintImageXObject: 85, paintInlineImageXObject: 86, paintImageMaskXObject: 83 };
const TEXT = "word ".repeat(100);

function docWith(pages: Record<number, number[] | null>): PdfDoc {
  return {
    numPages: Object.keys(pages).length,
    getPage: async (n: number) => {
      const ops = pages[n];
      const page = {
        getViewport: () => ({ width: 10, height: 10 }),
        getTextContent: async () => ({ items: [] }),
        render: () => ({ promise: Promise.resolve() }),
        ...(ops ? { getOperatorList: async () => ({ fnArray: ops, argsArray: ops.map(() => []) }) } : {}),
      };
      return page as unknown as PdfPage;
    },
  } as unknown as PdfDoc;
}

describe("wantsPageImage", () => {
  it("images pages with an image, a drawing or little text", () => {
    expect(wantsPageImage({ images: 1, paths: 0 }, TEXT)).toBe(true);
    expect(wantsPageImage({ images: 0, paths: PAGE_IMAGE_MIN_PATHS }, TEXT)).toBe(true);
    expect(wantsPageImage({ images: 0, paths: 0 }, "x".repeat(PAGE_IMAGE_MAX_CHARS - 1))).toBe(true);
  });

  it("leaves plain text pages, counting characters without spaces", () => {
    expect(wantsPageImage({ images: 0, paths: PAGE_IMAGE_MIN_PATHS - 1 }, TEXT)).toBe(false);
    expect(wantsPageImage({ images: 0, paths: 0 }, "x ".repeat(PAGE_IMAGE_MAX_CHARS - 1))).toBe(true);
  });
});

describe("pageDrawing", () => {
  it("counts image paints and drawn paths", async () => {
    const doc = docWith({ 1: [91, 91, 85, 44, 91, 83, 86] });
    expect(await pageDrawing(doc, 1, OPS)).toEqual({ images: 3, paths: 3 });
  });

  it("cannot say for a page without an operator list", async () => {
    expect(await pageDrawing(docWith({ 1: null }), 1, OPS)).toBeNull();
  });
});

describe("pdfPageImager", () => {
  it("turns failures into null so indexing goes on", async () => {
    const doc = docWith({ 1: [91] });
    const imager = pdfPageImager(doc, OPS, async () => {
      throw new Error("no canvas");
    });
    expect(await imager.render(1)).toBeNull();
    expect(await imager.drawing(1)).toEqual({ images: 0, paths: 1 });
    expect(await imager.drawing(9)).toBeNull();
  });
});
