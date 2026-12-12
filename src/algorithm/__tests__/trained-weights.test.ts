import { FSRS_WEIGHTS_STANDARD, FSRS6_WEIGHTS_VERSION, usableTrainedWeights } from "../fsrs-weights";

describe("trained weight sets a build can schedule with", () => {
  const weights = [...FSRS_WEIGHTS_STANDARD];

  it("uses a set trained for the model it schedules with", () => {
    expect(usableTrainedWeights({ weights, weightsVersion: FSRS6_WEIGHTS_VERSION })).toBe(weights);
  });

  it("passes over a set trained for another model, or with the wrong shape", () => {
    expect(usableTrainedWeights({ weights: Array(34).fill(1), weightsVersion: "fsrs-7" })).toBeUndefined();
    expect(usableTrainedWeights({ weights: Array(34).fill(1), weightsVersion: FSRS6_WEIGHTS_VERSION })).toBeUndefined();
    expect(usableTrainedWeights({ weights: [...weights.slice(0, 20), NaN], weightsVersion: FSRS6_WEIGHTS_VERSION })).toBeUndefined();
    expect(usableTrainedWeights(null)).toBeUndefined();
  });
});
