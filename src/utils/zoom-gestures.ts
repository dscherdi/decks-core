import {
  actualSizeScale,
  canPan,
  dismissOpacity,
  doubleTapScale,
  dragDismisses,
  isAtFit,
  onContent,
  panBy,
  pinchView,
  toggleZoom,
  type PinchStart,
  type ZoomBox,
  type ZoomPoint,
  type ZoomView,
} from "./zoom-view";

/** One pointer as the lightbox sees it, with no DOM types. */
export interface GesturePoint {
  id: number;
  /** In the stage's coordinates. */
  x: number;
  y: number;
  /** In window coordinates: the stage itself moves while it is dragged down to close. */
  screenY: number;
  time: number;
  touch: boolean;
}

export interface GestureResult {
  view?: ZoomView;
  /** How far the picture is dragged down to close, and how opaque the backdrop stays. */
  dismiss?: { dy: number; opacity: number };
  close?: boolean;
}

interface DragState {
  id: number;
  start: ZoomPoint;
  startScreenY: number;
  view: ZoomView;
  moved: boolean;
  touch: boolean;
  dismissing: boolean;
  dy: number;
  lastScreenY: number;
  lastTime: number;
  velocityY: number;
}

const TAP_SLOP = 6;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_SLOP = 30;
const RESTING = { dy: 0, opacity: 1 };

/**
 * Turns pointers into zoom, pan and close: one finger or the mouse drags, two fingers pinch,
 * a click toggles actual size, a double tap toggles 2.5 times fit, a drag down at fit closes.
 */
export class ZoomGestures {
  private points = new Map<number, ZoomPoint>();
  private drag: DragState | null = null;
  private pinch: PinchStart | null = null;
  private lastTap: { time: number; point: ZoomPoint } | null = null;

  constructor(private current: () => { view: ZoomView; box: ZoomBox } | null) {}

  down(p: GesturePoint): GestureResult {
    const state = this.current();
    if (!state) return {};
    this.points.set(p.id, { x: p.x, y: p.y });
    if (this.points.size === 2) {
      const wasDismissing = this.drag?.dismissing === true;
      const [a, b] = [...this.points.values()];
      this.pinch = { view: state.view, distance: Math.hypot(a.x - b.x, a.y - b.y), centre: midpoint(a, b) };
      this.drag = null;
      return wasDismissing ? { dismiss: RESTING } : {};
    }
    if (this.points.size === 1) this.startDrag(p, state.view);
    return {};
  }

  move(p: GesturePoint): GestureResult {
    const state = this.current();
    if (!state || !this.points.has(p.id)) return {};
    this.points.set(p.id, { x: p.x, y: p.y });
    if (this.pinch && this.points.size >= 2) {
      const [a, b] = [...this.points.values()];
      return { view: pinchView(this.pinch, Math.hypot(a.x - b.x, a.y - b.y), midpoint(a, b), state.box) };
    }
    const drag = this.drag;
    if (!drag || drag.id !== p.id) return {};
    const dx = p.x - drag.start.x;
    const dy = p.y - drag.start.y;
    if (!drag.moved && Math.hypot(dx, dy) < TAP_SLOP) return {};
    drag.moved = true;
    drag.velocityY = (p.screenY - drag.lastScreenY) / Math.max(1, p.time - drag.lastTime);
    drag.lastScreenY = p.screenY;
    drag.lastTime = p.time;
    if (!drag.dismissing && drag.touch && isAtFit(drag.view, state.box) && !canPan(drag.view, state.box) && dy > Math.abs(dx)) {
      drag.dismissing = true;
    }
    if (drag.dismissing) {
      drag.dy = Math.max(0, p.screenY - drag.startScreenY);
      return { dismiss: { dy: drag.dy, opacity: dismissOpacity(drag.dy, state.box.viewport.height) } };
    }
    return { view: panBy(drag.view, dx, dy, state.box) };
  }

  /** `finished` is false for a cancelled pointer, which never taps or closes. */
  up(p: GesturePoint, finished: boolean): GestureResult {
    if (!this.points.delete(p.id)) return {};
    const state = this.current();
    if (this.pinch) {
      if (this.points.size < 2) {
        this.pinch = null;
        const [rest] = [...this.points.entries()];
        // The finger left on the glass carries on as a drag that can no longer be a tap.
        if (rest && state) {
          const offset = p.screenY - p.y;
          this.startDrag({ id: rest[0], x: rest[1].x, y: rest[1].y, screenY: rest[1].y + offset, time: p.time, touch: true }, state.view);
          if (this.drag) this.drag.moved = true;
        }
      }
      return {};
    }
    const drag = this.drag;
    if (!drag || drag.id !== p.id || !state) return {};
    this.drag = null;
    if (drag.dismissing) {
      return finished && dragDismisses(drag.dy, drag.velocityY, state.box.viewport.height) ? { close: true } : { dismiss: RESTING };
    }
    return finished && !drag.moved ? this.tap(p, state.view, state.box) : {};
  }

  private startDrag(p: GesturePoint, view: ZoomView): void {
    this.drag = {
      id: p.id,
      start: { x: p.x, y: p.y },
      startScreenY: p.screenY,
      view,
      moved: false,
      touch: p.touch,
      dismissing: false,
      dy: 0,
      lastScreenY: p.screenY,
      lastTime: p.time,
      velocityY: 0,
    };
  }

  private tap(p: GesturePoint, view: ZoomView, box: ZoomBox): GestureResult {
    const point = { x: p.x, y: p.y };
    if (!onContent(point, view, box)) return { close: true };
    if (!p.touch) return { view: toggleZoom(view, point, actualSizeScale(box.limits), box) };
    const last = this.lastTap;
    if (last && p.time - last.time < DOUBLE_TAP_MS && Math.hypot(point.x - last.point.x, point.y - last.point.y) < DOUBLE_TAP_SLOP) {
      this.lastTap = null;
      return { view: toggleZoom(view, point, doubleTapScale(box.limits), box) };
    }
    this.lastTap = { time: p.time, point };
    return {};
  }
}

function midpoint(a: ZoomPoint, b: ZoomPoint): ZoomPoint {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
