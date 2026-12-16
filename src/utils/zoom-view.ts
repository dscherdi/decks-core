/** Zoom and pan for an enlarged picture: pure geometry, shared by the plugin's and the app's lightbox. */

export interface ZoomSize {
  width: number;
  height: number;
}

export interface ZoomPoint {
  x: number;
  y: number;
}

/** The content's top-left corner in the viewport, and its scale. */
export interface ZoomView {
  scale: number;
  x: number;
  y: number;
}

export interface ZoomLimits {
  /** The scale at which the whole content shows. */
  fit: number;
  min: number;
  max: number;
}

export interface ZoomBox {
  content: ZoomSize;
  viewport: ZoomSize;
  limits: ZoomLimits;
}

/** A small raster picture is enlarged at most this much to fill the screen; a vector picture passes a larger cap. */
export const DEFAULT_FIT_UPSCALE = 2;
/** How far past actual size (or past fit, for small content) zooming goes. */
const MAX_ZOOM_FACTOR = 4;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function usable(size: ZoomSize): boolean {
  return size.width > 0 && size.height > 0 && Number.isFinite(size.width) && Number.isFinite(size.height);
}

export function zoomLimits(content: ZoomSize, viewport: ZoomSize, fitUpscale = DEFAULT_FIT_UPSCALE): ZoomLimits {
  if (!usable(content) || !usable(viewport)) return { fit: 1, min: 1, max: 1 };
  const fit = Math.min(viewport.width / content.width, viewport.height / content.height, fitUpscale);
  return { fit, min: Math.min(fit, 1), max: Math.max(fit, 1) * MAX_ZOOM_FACTOR };
}

export function zoomBox(content: ZoomSize, viewport: ZoomSize, fitUpscale = DEFAULT_FIT_UPSCALE): ZoomBox {
  return { content, viewport, limits: zoomLimits(content, viewport, fitUpscale) };
}

/** Centred on an axis where the content is smaller than the viewport, edges kept outside it where larger. */
export function clampView(view: ZoomView, box: ZoomBox): ZoomView {
  const scale = clamp(view.scale, box.limits.min, box.limits.max);
  const axis = (offset: number, content: number, viewport: number): number => {
    const size = content * scale;
    return size <= viewport ? (viewport - size) / 2 : clamp(offset, viewport - size, 0);
  };
  return {
    scale,
    x: axis(view.x, box.content.width, box.viewport.width),
    y: axis(view.y, box.content.height, box.viewport.height),
  };
}

export function fitView(box: ZoomBox): ZoomView {
  return clampView({ scale: box.limits.fit, x: 0, y: 0 }, box);
}

export function isAtFit(view: ZoomView, box: ZoomBox): boolean {
  return Math.abs(view.scale - box.limits.fit) <= box.limits.fit * 0.01;
}

/** Scales to `scale` keeping the content point under `focal` where it is. */
export function zoomAt(view: ZoomView, scale: number, focal: ZoomPoint, box: ZoomBox): ZoomView {
  const next = clamp(scale, box.limits.min, box.limits.max);
  const ratio = next / view.scale;
  return clampView(
    { scale: next, x: focal.x - (focal.x - view.x) * ratio, y: focal.y - (focal.y - view.y) * ratio },
    box
  );
}

export function zoomBy(view: ZoomView, factor: number, focal: ZoomPoint, box: ZoomBox): ZoomView {
  return zoomAt(view, view.scale * factor, focal, box);
}

export function panBy(view: ZoomView, dx: number, dy: number, box: ZoomBox): ZoomView {
  return clampView({ scale: view.scale, x: view.x + dx, y: view.y + dy }, box);
}

/** Whether the content overflows the viewport, so a drag moves it. */
export function canPan(view: ZoomView, box: ZoomBox): boolean {
  return box.content.width * view.scale > box.viewport.width + 1 || box.content.height * view.scale > box.viewport.height + 1;
}

export function onContent(point: ZoomPoint, view: ZoomView, box: ZoomBox): boolean {
  return (
    point.x >= view.x &&
    point.y >= view.y &&
    point.x <= view.x + box.content.width * view.scale &&
    point.y <= view.y + box.content.height * view.scale
  );
}

export function viewportCentre(box: ZoomBox): ZoomPoint {
  return { x: box.viewport.width / 2, y: box.viewport.height / 2 };
}

/** A click on desktop: actual size, or half again past fit when the content is small. */
export function actualSizeScale(limits: ZoomLimits): number {
  return Math.min(limits.max, Math.max(1, limits.fit * 1.5));
}

export function doubleTapScale(limits: ZoomLimits): number {
  return Math.min(limits.max, limits.fit * 2.5);
}

/** From fit to `target` at the point, and from any zoom back to fit. */
export function toggleZoom(view: ZoomView, point: ZoomPoint, target: number, box: ZoomBox): ZoomView {
  return isAtFit(view, box) ? zoomAt(view, target, point, box) : fitView(box);
}

const LINE_PX = 16;
const PAGE_PX = 800;
/** Per pixel of wheel travel: a mouse notch of 100 zooms about 14%. */
const WHEEL_ZOOM_RATE = 0.0015;
/** A trackpad pinch sends small deltas with ctrlKey held. */
const PINCH_ZOOM_RATE = 0.01;

export type WheelGesture = { kind: "zoom"; factor: number } | { kind: "pan"; dx: number; dy: number };

/** Up and down zooms, as a mouse wheel does; sideways scrolling pans; a trackpad pinch zooms. */
export function wheelGesture(deltaX: number, deltaY: number, deltaMode: number, ctrlKey: boolean): WheelGesture {
  const unit = deltaMode === 1 ? LINE_PX : deltaMode === 2 ? PAGE_PX : 1;
  const dx = deltaX * unit;
  const dy = deltaY * unit;
  if (ctrlKey) return { kind: "zoom", factor: Math.exp(-dy * PINCH_ZOOM_RATE) };
  if (Math.abs(dx) > Math.abs(dy)) return { kind: "pan", dx: -dx, dy: -dy };
  return { kind: "zoom", factor: Math.exp(-dy * WHEEL_ZOOM_RATE) };
}

export interface PinchStart {
  view: ZoomView;
  distance: number;
  centre: ZoomPoint;
}

/** Scales by how far the fingers spread, keeping the content under their first midpoint under the current one. */
export function pinchView(start: PinchStart, distance: number, centre: ZoomPoint, box: ZoomBox): ZoomView {
  if (start.distance <= 0) return start.view;
  const scale = clamp((start.view.scale * distance) / start.distance, box.limits.min, box.limits.max);
  const px = (start.centre.x - start.view.x) / start.view.scale;
  const py = (start.centre.y - start.view.y) / start.view.scale;
  return clampView({ scale, x: centre.x - px * scale, y: centre.y - py * scale }, box);
}

const KEY_ZOOM_STEP = 1.25;
const KEY_PAN_STEP = 80;

export type LightboxKey =
  | { kind: "close" }
  | { kind: "zoom"; factor: number }
  | { kind: "fit" }
  | { kind: "pan"; dx: number; dy: number };

/** What a key does in the lightbox; null for keys it ignores (which still go no further). */
export function lightboxKey(key: string): LightboxKey | null {
  switch (key) {
    case "Escape":
      return { kind: "close" };
    case "+":
    case "=":
      return { kind: "zoom", factor: KEY_ZOOM_STEP };
    case "-":
    case "_":
      return { kind: "zoom", factor: 1 / KEY_ZOOM_STEP };
    case "0":
      return { kind: "fit" };
    case "ArrowLeft":
      return { kind: "pan", dx: KEY_PAN_STEP, dy: 0 };
    case "ArrowRight":
      return { kind: "pan", dx: -KEY_PAN_STEP, dy: 0 };
    case "ArrowUp":
      return { kind: "pan", dx: 0, dy: KEY_PAN_STEP };
    case "ArrowDown":
      return { kind: "pan", dx: 0, dy: -KEY_PAN_STEP };
    default:
      return null;
  }
}

/** A downward drag at fit closes once it passes this share of the viewport, or flicks fast enough. */
const DISMISS_SHARE = 0.18;
const DISMISS_SPEED = 0.6;

export function dragDismisses(dy: number, velocityY: number, viewportHeight: number): boolean {
  return dy > viewportHeight * DISMISS_SHARE || (dy > 24 && velocityY > DISMISS_SPEED);
}

/** How opaque the backdrop stays while a picture is dragged down to close. */
export function dismissOpacity(dy: number, viewportHeight: number): number {
  if (dy <= 0 || viewportHeight <= 0) return 1;
  return clamp(1 - dy / (viewportHeight * 0.6), 0.2, 1);
}
