import {
  actualSizeScale,
  clampView,
  dismissOpacity,
  doubleTapScale,
  dragDismisses,
  fitView,
  isAtFit,
  lightboxKey,
  panBy,
  pinchView,
  toggleZoom,
  wheelGesture,
  zoomAt,
  zoomBox,
  zoomBy,
  zoomLimits,
} from "../zoom-view";

const wide = { width: 2000, height: 700 };
const screen = { width: 1184, height: 632 };

describe("zoom limits", () => {
  it("fits a wide diagram to the viewport's width", () => {
    const limits = zoomLimits(wide, screen);
    expect(limits.fit).toBeCloseTo(0.592, 3);
    expect(limits.min).toBeCloseTo(limits.fit);
    expect(limits.max).toBe(4);
  });

  it("enlarges a small picture at most twice, and lets it shrink to actual size", () => {
    const limits = zoomLimits({ width: 100, height: 50 }, screen);
    expect(limits.fit).toBe(2);
    expect(limits.min).toBe(1);
    expect(limits.max).toBe(8);
  });

  it("lets a vector picture fill the screen with a larger cap", () => {
    expect(zoomLimits({ width: 300, height: 100 }, screen, Infinity).fit).toBeCloseTo(3.947, 3);
  });

  it("falls back to 1 for sizes it cannot use", () => {
    expect(zoomLimits({ width: 0, height: 10 }, screen)).toEqual({ fit: 1, min: 1, max: 1 });
    expect(zoomLimits(wide, { width: Number.NaN, height: 10 })).toEqual({ fit: 1, min: 1, max: 1 });
  });
});

describe("placing the content", () => {
  const box = zoomBox(wide, screen);

  it("centres the content at fit", () => {
    const view = fitView(box);
    expect(view.x).toBeCloseTo(0);
    expect(view.y).toBeCloseTo((632 - 700 * view.scale) / 2);
    expect(isAtFit(view, box)).toBe(true);
  });

  it("keeps the edges outside the viewport once the content is larger", () => {
    const view = clampView({ scale: 1, x: 200, y: -5000 }, box);
    expect(view.x).toBe(0);
    expect(view.y).toBe(632 - 700);
    expect(clampView({ scale: 1, x: -5000, y: 0 }, box).x).toBe(1184 - 2000);
  });

  it("clamps the scale to the limits", () => {
    expect(clampView({ scale: 100, x: 0, y: 0 }, box).scale).toBe(4);
    expect(clampView({ scale: 0.01, x: 0, y: 0 }, box).scale).toBeCloseTo(box.limits.min);
  });
});

describe("zooming and panning", () => {
  const box = zoomBox(wide, screen);

  it("keeps the point under the pointer still", () => {
    const start = fitView(box);
    const focal = { x: 700, y: 300 };
    const contentX = (focal.x - start.x) / start.scale;
    const contentY = (focal.y - start.y) / start.scale;
    const next = zoomAt(start, 1, focal, box);
    expect(next.scale).toBe(1);
    expect(next.x + contentX * next.scale).toBeCloseTo(focal.x);
    expect(next.y + contentY * next.scale).toBeCloseTo(focal.y);
  });

  it("multiplies the scale and stops at the limits", () => {
    const start = fitView(box);
    expect(zoomBy(start, 2, { x: 0, y: 0 }, box).scale).toBeCloseTo(start.scale * 2);
    expect(zoomBy(start, 0.1, { x: 0, y: 0 }, box).scale).toBeCloseTo(box.limits.min);
  });

  it("pans only as far as the content reaches", () => {
    const zoomed = zoomAt(fitView(box), 1, { x: 0, y: 0 }, box);
    expect(panBy(zoomed, -300, 0, box).x).toBe(zoomed.x - 300);
    expect(panBy(zoomed, 10_000, 10_000, box)).toMatchObject({ x: 0, y: 0 });
  });

  it("toggles between fit and a target at the point, and back to fit", () => {
    const start = fitView(box);
    const zoomed = toggleZoom(start, { x: 600, y: 300 }, actualSizeScale(box.limits), box);
    expect(zoomed.scale).toBe(1);
    expect(toggleZoom(zoomed, { x: 600, y: 300 }, 1, box)).toEqual(fitView(box));
  });

  it("picks actual size on desktop and 2.5 times fit for a double tap", () => {
    expect(actualSizeScale(box.limits)).toBe(1);
    expect(actualSizeScale(zoomLimits({ width: 100, height: 50 }, screen))).toBe(3);
    expect(doubleTapScale(box.limits)).toBeCloseTo(box.limits.fit * 2.5);
  });
});

describe("pinch", () => {
  const box = zoomBox(wide, { width: 390, height: 650 });

  it("scales with the fingers' spread around their midpoint", () => {
    const view = fitView(box);
    const centre = { x: 200, y: 320 };
    const start = { view, distance: 100, centre };
    const next = pinchView(start, 250, centre, box);
    expect(next.scale).toBeCloseTo(view.scale * 2.5);
    const contentX = (centre.x - view.x) / view.scale;
    expect(next.x + contentX * next.scale).toBeCloseTo(centre.x);
  });

  it("follows the midpoint as it moves", () => {
    const view = zoomAt(fitView(box), 1, { x: 195, y: 325 }, box);
    const start = { view, distance: 100, centre: { x: 200, y: 300 } };
    const moved = pinchView(start, 100, { x: 150, y: 300 }, box);
    expect(moved.x).toBeCloseTo(view.x - 50);
  });

  it("leaves the view alone for a zero start distance", () => {
    const view = fitView(box);
    expect(pinchView({ view, distance: 0, centre: { x: 0, y: 0 } }, 50, { x: 0, y: 0 }, box)).toBe(view);
  });
});

describe("wheel", () => {
  it("zooms on a vertical wheel, out when scrolling down", () => {
    const down = wheelGesture(0, 100, 0, false);
    expect(down.kind).toBe("zoom");
    if (down.kind === "zoom") expect(down.factor).toBeCloseTo(Math.exp(-0.15));
    const up = wheelGesture(0, -3, 1, false);
    if (up.kind === "zoom") expect(up.factor).toBeGreaterThan(1);
  });

  it("pans on sideways scrolling", () => {
    expect(wheelGesture(-40, 10, 0, false)).toEqual({ kind: "pan", dx: 40, dy: -10 });
  });

  it("zooms faster on a trackpad pinch", () => {
    const pinch = wheelGesture(0, -10, 0, true);
    expect(pinch.kind).toBe("zoom");
    if (pinch.kind === "zoom") expect(pinch.factor).toBeCloseTo(Math.exp(0.1));
  });
});

describe("keys and closing", () => {
  it("maps the lightbox keys and ignores the review's", () => {
    expect(lightboxKey("Escape")).toEqual({ kind: "close" });
    expect(lightboxKey("=")).toEqual({ kind: "zoom", factor: 1.25 });
    expect(lightboxKey("-")).toEqual({ kind: "zoom", factor: 0.8 });
    expect(lightboxKey("0")).toEqual({ kind: "fit" });
    expect(lightboxKey("ArrowRight")).toEqual({ kind: "pan", dx: -80, dy: 0 });
    for (const key of [" ", "1", "2", "3", "4", "Enter", "n"]) expect(lightboxKey(key)).toBeNull();
  });

  it("closes on a long drag or a quick flick down", () => {
    expect(dragDismisses(200, 0, 844)).toBe(true);
    expect(dragDismisses(60, 1.2, 844)).toBe(true);
    expect(dragDismisses(60, 0.2, 844)).toBe(false);
    expect(dragDismisses(-300, 2, 844)).toBe(false);
  });

  it("fades the backdrop as the picture is dragged", () => {
    expect(dismissOpacity(0, 800)).toBe(1);
    expect(dismissOpacity(240, 800)).toBeCloseTo(0.5);
    expect(dismissOpacity(5000, 800)).toBe(0.2);
  });
});
