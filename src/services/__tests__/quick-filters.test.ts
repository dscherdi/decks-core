import type { FilterDefinition } from "../../database/types";
import { chosenValues, quickFilterOf, STATE_RULES, stateChoiceOf, valuesRule, withQuickFilter } from "../quick-filters";

const empty: FilterDefinition = { version: 1, logic: "AND", rules: [] };

describe("quick filters", () => {
  it("sets, widens and drops a chip without touching the other rules", () => {
    const lapses = { field: "lapses", operator: "greater_than", value: "3" } as const;
    let def: FilterDefinition = { ...empty, rules: [lapses] };
    def = withQuickFilter(def, "tag", valuesRule("tag", ["exam"]));
    expect(def.rules[1]).toEqual({ field: "tags", operator: "contains", value: "exam" });
    def = withQuickFilter(def, "tag", valuesRule("tag", ["exam", "hard"]));
    expect(def.rules).toHaveLength(2);
    expect(chosenValues(def, "tag")).toEqual(["exam", "hard"]);
    expect(withQuickFilter(def, "tag", valuesRule("tag", [])).rules).toEqual([lapses]);
  });

  it("reads back every state it can set, and leaves other rules to the filter sheet", () => {
    for (const [choice, rule] of Object.entries(STATE_RULES)) expect(stateChoiceOf(rule)).toBe(choice);
    expect(quickFilterOf({ field: "tags", operator: "not_contains", value: "exam" })).toBeNull();
    expect(quickFilterOf({ field: "isLeech", operator: "equals", value: "false" })).toBeNull();
  });
});
