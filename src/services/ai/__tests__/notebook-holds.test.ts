import { NotebookHolds } from "../notebook-holds";

describe("which screen holds a notebook", () => {
  it("is the last one that opened it, until that one is left", () => {
    const holds = new NotebookHolds<object>();
    const first = {};
    const second = {};
    holds.take("a", first);
    expect(holds.holder("a")).toBe(first);
    holds.leave(first);
    expect(holds.holder("a")).toBeUndefined();
    holds.take("a", second);
    holds.leave(first);
    expect(holds.holder("a")).toBe(second);
  });

  it("lets a left screen write only while nobody opened the notebook after it", () => {
    const holds = new NotebookHolds<object>();
    const first = {};
    const second = {};
    holds.take("a", first);
    holds.leave(first);
    expect(holds.isLatest("a", first)).toBe(true);
    holds.take("a", second);
    holds.leave(second);
    expect(holds.isLatest("a", first)).toBe(false);
    expect(holds.isLatest("a", second)).toBe(true);
  });

  it("counts a notebook made on the screen itself, which was never opened", () => {
    const holds = new NotebookHolds<object>();
    const maker = {};
    expect(holds.isLatest("new", maker)).toBe(true);
    holds.take("new", {});
    expect(holds.isLatest("new", maker)).toBe(false);
  });
});
