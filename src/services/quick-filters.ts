import type { FilterDefinition, FilterField, FilterRule } from "../database/types";

/** The filters with a chip of their own in the card browser. */
export type QuickFilter = "deck" | "tag" | "state";

const FIELD_FILTERS: Partial<Record<FilterField, QuickFilter>> = {
  deckId: "deck",
  tags: "tag",
  state: "state",
  dueDate: "state",
  isSuspended: "state",
  isBuried: "state",
  isLeech: "state",
  isDense: "state"
};

export type StateChoice = "due" | "new" | "review" | "suspended" | "buried" | "leech" | "dense";

export const STATE_RULES: Record<StateChoice, FilterRule> = {
  due: { field: "dueDate", operator: "is_due", value: "" },
  new: { field: "state", operator: "is_new", value: "" },
  review: { field: "state", operator: "equals", value: "review" },
  suspended: { field: "isSuspended", operator: "equals", value: "true" },
  buried: { field: "isBuried", operator: "equals", value: "true" },
  leech: { field: "isLeech", operator: "equals", value: "true" },
  dense: { field: "isDense", operator: "equals", value: "true" }
};

/** The chip a rule belongs to, or null for a rule only the filter sheet can say. */
export function quickFilterOf(rule: FilterRule): QuickFilter | null {
  const kind = FIELD_FILTERS[rule.field] ?? null;
  if (kind === "deck") return rule.operator === "equals" || rule.operator === "in" ? kind : null;
  if (kind === "tag") return rule.operator === "contains" || rule.operator === "in" ? kind : null;
  if (kind === "state") return stateChoiceOf(rule) ? kind : null;
  return null;
}

export function stateChoiceOf(rule: FilterRule): StateChoice | null {
  const found = Object.entries(STATE_RULES).find(
    ([, known]) => known.field === rule.field && known.operator === rule.operator && known.value === rule.value
  );
  return found ? (found[0] as StateChoice) : null;
}

/** The values a deck or tag chip holds. */
export function chosenValues(definition: FilterDefinition, kind: "deck" | "tag"): string[] {
  const rule = definition.rules.find((candidate) => quickFilterOf(candidate) === kind);
  return rule ? rule.value.split(",").map((value) => value.trim()).filter(Boolean) : [];
}

/** The filter with a chip"s rule replaced in place, added, or dropped when `rule` is null. */
export function withQuickFilter(definition: FilterDefinition, kind: QuickFilter, rule: FilterRule | null): FilterDefinition {
  const at = definition.rules.findIndex((candidate) => quickFilterOf(candidate) === kind);
  const rules = [...definition.rules];
  if (at >= 0) rules.splice(at, 1, ...(rule ? [rule] : []));
  else if (rule) rules.push(rule);
  return { ...definition, rules };
}

/** A deck or tag chip"s rule for its values: one, any of several, or none. */
export function valuesRule(kind: "deck" | "tag", values: readonly string[]): FilterRule | null {
  if (values.length === 0) return null;
  const field = kind === "deck" ? "deckId" : "tags";
  if (values.length > 1) return { field, operator: "in", value: values.join(",") };
  return { field, operator: kind === "deck" ? "equals" : "contains", value: values[0] };
}
