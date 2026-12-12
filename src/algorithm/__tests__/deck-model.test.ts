import { FSRS7_DEFAULT_WEIGHTS } from "../fsrs7";
import { deckModel } from "../deck-model";
import type { FsrsWeightSet } from "../../database/types";

function set(id: string, weights: number[], weightsVersion: string): FsrsWeightSet {
  return {
    id,
    weights,
    trainedAt: "2026-12-01T00:00:00.000Z",
    reviewsTrained: 500,
    cardsTrained: 50,
    beforeLogLoss: null,
    afterLogLoss: null,
    steps: 0,
    durationMs: 0,
    weightsVersion,
    created: "2026-12-01T00:00:00.000Z",
    modified: "2026-12-01T00:00:00.000Z",
  };
}

const fsrs7 = set("ws7", [...FSRS7_DEFAULT_WEIGHTS].map((w, i) => (i === 0 ? 0.2 : w)), "fsrs-7");
const fsrs6 = set("ws6", Array.from({ length: 21 }, () => 0.5), "fsrs-6");

describe("the model a deck schedules with", () => {
  it("is FSRS-7 with the default weights for an untrained deck, whatever is trained", () => {
    const model = deckModel("STANDARD", { fsrs7, fsrs6 });
    expect(model).toEqual({ model: "fsrs-7", weights: [...FSRS7_DEFAULT_WEIGHTS], trained: false, setId: null });
  });

  it("is the FSRS-7 set in use for a Trained deck", () => {
    expect(deckModel("TRAINED", { fsrs7, fsrs6 })).toMatchObject({ model: "fsrs-7", trained: true, setId: "ws7" });
  });

  it("keeps a Trained deck with only an FSRS-6 set on it until it trains again", () => {
    expect(deckModel("TRAINED", { fsrs7: null, fsrs6 })).toMatchObject({ model: "fsrs-6", trained: true, setId: "ws6" });
  });

  it("falls back to FSRS-7's defaults for a Trained deck with nothing usable", () => {
    const broken = set("ws7x", [1, 2, 3], "fsrs-7");
    expect(deckModel("TRAINED", { fsrs7: broken, fsrs6: null })).toMatchObject({ model: "fsrs-7", trained: false, setId: null });
  });
});
