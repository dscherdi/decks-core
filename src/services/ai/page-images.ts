import type { PdfDoc } from "../pdf/pdf";
import type { RefactorImage } from "./types";

/** What a PDF page draws besides text, counted from pdf.js's operator list. */
export interface PageDrawing {
  images: number;
  paths: number;
}

/** The pdf.js operator codes the count reads; each platform passes its build's `OPS`. */
export interface PdfDrawingOps {
  constructPath: number;
  paintImageXObject: number;
  paintInlineImageXObject: number;
  paintImageXObjectRepeat?: number;
  paintImageMaskXObject?: number;
}

/** A page with this many drawn paths or more is embedded with its image (EMBEDDINGS_BAKEOFF.md, page images). */
export const PAGE_IMAGE_MIN_PATHS = 100;
/** A page with fewer characters than this is embedded with its image. */
export const PAGE_IMAGE_MAX_CHARS = 200;
/** Pages embedded with their image per source, at most. */
export const MAX_PAGE_IMAGES = 300;

/** Whether a page is embedded with its image: it holds images, a drawing, or little text. */
export function wantsPageImage(drawing: PageDrawing, text: string): boolean {
  return drawing.images > 0 || drawing.paths >= PAGE_IMAGE_MIN_PATHS || text.replace(/\s+/g, "").length < PAGE_IMAGE_MAX_CHARS;
}

/** Counts a page's images and drawn paths, or null when the page cannot say. */
export async function pageDrawing(doc: PdfDoc, pageNum: number, ops: PdfDrawingOps): Promise<PageDrawing | null> {
  const page = await doc.getPage(pageNum);
  if (!page.getOperatorList) return null;
  const { fnArray } = await page.getOperatorList();
  const imageOps = new Set(
    [ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageXObjectRepeat, ops.paintImageMaskXObject].filter(
      (op): op is number => typeof op === "number",
    ),
  );
  let images = 0;
  let paths = 0;
  for (const op of fnArray) {
    if (imageOps.has(op)) images++;
    else if (op === ops.constructPath) paths++;
  }
  return { images, paths };
}

/** A PDF source's pages for embedding with their images. */
export interface PageImager {
  drawing(pageNum: number): Promise<PageDrawing | null>;
  render(pageNum: number): Promise<RefactorImage | null>;
}

/** The imager for an open PDF: pdf.js counts the drawing, the platform renders the page. */
export function pdfPageImager(
  doc: PdfDoc,
  ops: PdfDrawingOps,
  render: (doc: PdfDoc, pageNum: number) => Promise<RefactorImage>,
): PageImager {
  return {
    drawing: (n) => pageDrawing(doc, n, ops).catch(() => null),
    render: (n) => render(doc, n).catch(() => null),
  };
}
