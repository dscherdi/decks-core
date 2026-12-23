/** Freehand strokes in the pad's own CSS pixels, and drawing them into a 2D context. */
export interface InkPoint {
  x: number;
  y: number;
}

export type InkTool = "pen" | "eraser";

export interface InkStroke {
  tool: InkTool;
  color: string;
  size: number;
  points: InkPoint[];
}

/** The part of a canvas context that ink needs. */
export interface InkContext {
  globalCompositeOperation: string;
  strokeStyle: string | object;
  fillStyle: string | object;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
}

/** The eraser cuts ink away instead of laying it down. */
export function drawInkStroke(ctx: InkContext, stroke: InkStroke): void {
  const [first, ...rest] = stroke.points;
  if (!first) return;
  ctx.globalCompositeOperation = stroke.tool === "eraser" ? "destination-out" : "source-over";
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.size;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  // A tap still leaves a dot.
  if (rest.length === 0) ctx.lineTo(first.x + 0.1, first.y + 0.1);
  for (const { x, y } of rest) ctx.lineTo(x, y);
  ctx.stroke();
  ctx.globalCompositeOperation = "source-over";
}

/** Whether the pen left anything; an eraser alone leaves nothing. */
export function hasInk(strokes: readonly InkStroke[]): boolean {
  return strokes.some((stroke) => stroke.tool === "pen" && stroke.points.length > 0);
}

const EXPORT_INK = "#1c1c1e";
const EXPORT_MARGIN = 24;
const EXPORT_MIN_EDGE = 160;
const EXPORT_MAX_EDGE = 1600;

/** The inked part of the pad and the picture it exports to. */
export interface InkFrame {
  x: number;
  y: number;
  /** Size of the exported picture in pixels. */
  width: number;
  height: number;
  /** Exported pixels per pad pixel. */
  ratio: number;
}

/** What an export shows: the ink with a margin, at up to twice its size; null without ink. */
export function inkFrame(strokes: readonly InkStroke[]): InkFrame | null {
  if (!hasInk(strokes)) return null;
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const stroke of strokes) {
    if (stroke.tool !== "pen") continue;
    for (const { x, y } of stroke.points) {
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
  }
  const width = Math.max(EXPORT_MIN_EDGE, right - left + 2 * EXPORT_MARGIN);
  const height = Math.max(EXPORT_MIN_EDGE, bottom - top + 2 * EXPORT_MARGIN);
  const ratio = Math.min(2, EXPORT_MAX_EDGE / Math.max(width, height));
  return {
    x: (left + right - width) / 2,
    y: (top + bottom - height) / 2,
    width: Math.round(width * ratio),
    height: Math.round(height * ratio),
    ratio,
  };
}

/** Draws the export into a context of the frame's size: dark ink on white, whatever the theme it was drawn in. */
export function paintInk(ctx: InkContext, strokes: readonly InkStroke[], frame: InkFrame): void {
  const { ratio } = frame;
  ctx.setTransform(ratio, 0, 0, ratio, -frame.x * ratio, -frame.y * ratio);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const stroke of strokes) drawInkStroke(ctx, { ...stroke, color: EXPORT_INK });
  // The eraser cuts to transparent, so the white goes under the ink at the end.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "destination-over";
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, frame.width, frame.height);
  ctx.globalCompositeOperation = "source-over";
}
