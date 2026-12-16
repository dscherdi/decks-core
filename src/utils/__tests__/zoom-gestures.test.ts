import { ZoomGestures, type GesturePoint } from "../zoom-gestures";
import { fitView, zoomAt, zoomBox, type ZoomBox, type ZoomView } from "../zoom-view";

const box: ZoomBox = zoomBox({ width: 2000, height: 700 }, { width: 1000, height: 600 });

function rig(start: ZoomView = fitView(box)) {
  let view = start;
  const gestures = new ZoomGestures(() => ({ view, box }));
  const apply = (result: ReturnType<ZoomGestures["move"]>) => {
    if (result.view) view = result.view;
    return result;
  };
  return { gestures, apply, view: () => view };
}

function point(id: number, x: number, y: number, time: number, touch = true, stageTop = 0): GesturePoint {
  return { id, x, y, screenY: y + stageTop, time, touch };
}

describe("drag", () => {
  it("pans a zoomed picture", () => {
    const { gestures, apply, view } = rig(zoomAt(fitView(box), 1, { x: 500, y: 300 }, box));
    const before = view();
    gestures.down(point(1, 500, 300, 0));
    apply(gestures.move(point(1, 400, 300, 16)));
    expect(view().x).toBeCloseTo(before.x - 100);
    expect(apply(gestures.up(point(1, 400, 300, 32), true))).toEqual({});
  });

  it("ignores movement inside the tap slop", () => {
    const { gestures } = rig();
    gestures.down(point(1, 500, 300, 0));
    expect(gestures.move(point(1, 503, 302, 16))).toEqual({});
  });
});

describe("pinch", () => {
  it("zooms with two fingers and hands the remaining finger a drag that is no tap", () => {
    const { gestures, apply, view } = rig();
    const fit = view().scale;
    gestures.down(point(1, 450, 300, 0));
    gestures.down(point(2, 550, 300, 0));
    apply(gestures.move(point(2, 750, 300, 16)));
    expect(view().scale).toBeCloseTo(fit * 3);
    gestures.up(point(2, 750, 300, 32), true);
    expect(gestures.up(point(1, 450, 300, 48), true)).toEqual({});
  });
});

describe("taps", () => {
  it("toggles actual size on a mouse click and back to fit", () => {
    const { gestures, apply, view } = rig();
    gestures.down(point(1, 500, 300, 0, false));
    apply(gestures.up(point(1, 500, 300, 50, false), true));
    expect(view().scale).toBe(1);
    gestures.down(point(1, 500, 300, 100, false));
    apply(gestures.up(point(1, 500, 300, 150, false), true));
    expect(view()).toEqual(fitView(box));
  });

  it("zooms on a double tap and not on a single one", () => {
    const { gestures, apply, view } = rig();
    const fit = view().scale;
    gestures.down(point(1, 500, 300, 0));
    expect(apply(gestures.up(point(1, 500, 300, 40), true))).toEqual({});
    gestures.down(point(1, 502, 301, 160));
    apply(gestures.up(point(1, 502, 301, 200), true));
    expect(view().scale).toBeCloseTo(fit * 2.5);
  });

  it("does not pair taps that are too far apart in time", () => {
    const { gestures } = rig();
    gestures.down(point(1, 500, 300, 0));
    gestures.up(point(1, 500, 300, 40), true);
    gestures.down(point(1, 500, 300, 600));
    expect(gestures.up(point(1, 500, 300, 640), true)).toEqual({});
  });

  it("closes on a tap beside the picture", () => {
    const { gestures } = rig();
    gestures.down(point(1, 500, 20, 0));
    expect(gestures.up(point(1, 500, 20, 40), true)).toEqual({ close: true });
  });

  it("never taps for a cancelled pointer", () => {
    const { gestures } = rig();
    gestures.down(point(1, 500, 20, 0));
    expect(gestures.up(point(1, 500, 20, 40), false)).toEqual({});
  });
});

describe("drag down to close", () => {
  it("measures the drag in window coordinates while the stage follows the finger", () => {
    const { gestures } = rig();
    gestures.down(point(1, 500, 300, 0, true, 0));
    expect(gestures.move(point(1, 500, 340, 16, true, 0)).dismiss?.dy).toBe(40);
    // The stage now sits 40 lower, so the finger at window y 500 reads as 460 inside it.
    const result = gestures.move(point(1, 500, 460, 32, true, 40));
    expect(result.dismiss?.dy).toBe(200);
    expect(result.dismiss?.opacity).toBeLessThan(1);
    expect(gestures.up(point(1, 500, 460, 48, true, 40), true)).toEqual({ close: true });
  });

  it("springs back after a short slow drag", () => {
    const { gestures } = rig();
    gestures.down(point(1, 500, 300, 0));
    gestures.move(point(1, 500, 330, 400));
    expect(gestures.up(point(1, 500, 330, 800), true)).toEqual({ dismiss: { dy: 0, opacity: 1 } });
  });

  it("pans instead when the picture is zoomed in, and never with a mouse", () => {
    const zoomed = rig(zoomAt(fitView(box), 1, { x: 500, y: 300 }, box));
    zoomed.gestures.down(point(1, 500, 300, 0));
    expect(zoomed.gestures.move(point(1, 500, 400, 16)).view).toBeDefined();
    const mouse = rig();
    mouse.gestures.down(point(1, 500, 300, 0, false));
    expect(mouse.gestures.move(point(1, 500, 400, 16, false)).dismiss).toBeUndefined();
  });

  it("drops the drag when a second finger lands", () => {
    const { gestures } = rig();
    gestures.down(point(1, 500, 300, 0));
    gestures.move(point(1, 500, 360, 16));
    expect(gestures.down(point(2, 600, 360, 20))).toEqual({ dismiss: { dy: 0, opacity: 1 } });
  });
});
