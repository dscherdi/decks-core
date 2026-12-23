// A drawn, pictured or typed answer as it is handed in, and the picture a drawing exports to.
import { answerFromDraft, emptyAnswerDraft, type ExamAnswerDraft } from "../exam-answer-draft";
import { hasInk, inkFrame, paintInk, type InkContext, type InkStroke } from "../../utils/ink";

const line = (tool: InkStroke["tool"], ...points: Array<[number, number]>): InkStroke => ({
  tool,
  color: "#ffffff",
  size: 3,
  points: points.map(([x, y]) => ({ x, y })),
});

const NAMES = { drawing: "Drawing", picture: "Picture" };
const picture = { mimeType: "image/jpeg", dataBase64: "cGhvdG8=" };

describe("a draft as the answer", () => {
  const full: ExamAnswerDraft = { way: "type", text: "sugar", strokes: [line("pen", [1, 1])], picture };

  it("is only what was entered the way on screen", () => {
    const encode = jest.fn(() => "aW5r");
    expect(answerFromDraft(full, NAMES, encode)).toEqual({ kind: "typed", text: "sugar", selfVerdict: null });
    expect(answerFromDraft({ ...full, way: "picture" }, NAMES, encode)).toMatchObject({ kind: "picture", image: picture, label: "Picture" });
    expect(answerFromDraft({ ...full, way: "draw" }, NAMES, encode)).toMatchObject({ kind: "picture", label: "Drawing" });
    expect(encode).not.toHaveBeenCalled();
  });

  it("encodes a drawing once, when it is first looked at", () => {
    const encode = jest.fn(() => "aW5r");
    const given = answerFromDraft({ ...full, way: "draw" }, NAMES, encode);
    if (given.kind !== "picture") throw new Error("not a picture");
    expect([given.image.dataBase64, given.image.dataBase64, given.image.mimeType]).toEqual(["aW5r", "aW5r", "image/png"]);
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it("is blank on an empty pad, a pad only erased on, and without a picture", () => {
    const blank = { kind: "typed", text: "", selfVerdict: null };
    for (const draft of [
      { ...full, way: "draw" as const, strokes: [] },
      { ...full, way: "draw" as const, strokes: [line("eraser", [1, 1])] },
      { ...full, way: "picture" as const, picture: null },
      emptyAnswerDraft(),
    ]) {
      expect(answerFromDraft(draft, NAMES, () => "")).toEqual(blank);
    }
  });
});

describe("an exported drawing", () => {
  it("is cut to the ink with a margin, and a small mark keeps a readable picture", () => {
    expect(hasInk([line("eraser", [1, 1])])).toBe(false);
    expect(inkFrame([line("eraser", [0, 0])])).toBeNull();
    expect(inkFrame([line("pen", [100, 50], [500, 350]), line("eraser", [900, 900])])).toEqual({ x: 76, y: 26, width: 896, height: 696, ratio: 2 });
    expect(inkFrame([line("pen", [100, 100])])).toEqual({ x: 20, y: 20, width: 320, height: 320, ratio: 2 });
    expect(inkFrame([line("pen", [0, 0], [3000, 100])])?.width).toBe(1600);
  });

  it("is dark ink on white, with the white laid under what the eraser cut", () => {
    const calls: string[] = [];
    const ctx: InkContext = {
      set globalCompositeOperation(value: string) { calls.push(value); },
      set strokeStyle(value: string | object) { calls.push(`ink ${String(value)}`); },
      set fillStyle(value: string | object) { calls.push(`fill ${String(value)}`); },
      lineWidth: 0,
      lineCap: "",
      lineJoin: "",
      beginPath: () => undefined,
      moveTo: () => undefined,
      lineTo: () => undefined,
      stroke: () => calls.push("stroke"),
      fillRect: () => calls.push("rect"),
      setTransform: () => undefined,
    };
    const strokes = [line("pen", [0, 0], [50, 50]), line("eraser", [10, 10], [20, 20])];
    const frame = inkFrame(strokes);
    if (!frame) throw new Error("no ink");
    paintInk(ctx, strokes, frame);
    expect(calls).toEqual([
      "source-over", "ink #1c1c1e", "stroke", "source-over",
      "destination-out", "ink #1c1c1e", "stroke", "source-over",
      "destination-over", "fill #ffffff", "rect", "source-over",
    ]);
  });
});
