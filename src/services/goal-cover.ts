import type { IDatabaseService } from "../database/DatabaseService.interface";
import type { DecksSettings } from "../settings";
import { keepScopeDecks, scopeTrail, type ScopeKind, type ScopeNode } from "../utils/stats-scope";
import { goalDeckIds } from "./goal-progress";
import { StatisticsService } from "./StatisticsService";

/** A deck, folder, tag or library course as a goal covers it. */
export interface GoalCover {
  scope: string;
  name: string;
  kind: ScopeKind;
  /** The library course a single deck belongs to. */
  course: string | null;
  /** The decks to plan, and their names. */
  deckIds: string[];
  decks: string[];
}

/** Everything a goal can be set for: decks that can't have one, and branches with nothing else, are left out. */
export async function loadGoalScopes(db: IDatabaseService, settings: DecksSettings): Promise<ScopeNode> {
  const [decks, tree] = await Promise.all([
    db.getAllDecksWithProfiles(),
    new StatisticsService(db, settings).getScopeTree({ customDecks: false }),
  ]);
  const wanted = new Set(
    goalDeckIds(
      decks.map((deck) => deck.id),
      decks
    )
  );
  return keepScopeDecks(tree, (id) => wanted.has(id));
}

/** What a goal on this scope covers; null when nothing in it can have one. */
export function goalCover(scopes: ScopeNode, scope: string): GoalCover | null {
  const trail = scopeTrail(scopes, scope);
  if (!trail || trail.node.kind === "all" || trail.node.kind === "section") return null;
  const { node, above } = trail;
  const names = new Map<string, string>();
  const walk = (inner: ScopeNode): void => {
    if (inner.kind === "deck") names.set(inner.scope, inner.name);
    inner.children.forEach(walk);
  };
  walk(node);
  return {
    scope,
    name: node.name,
    kind: node.kind,
    course: node.kind === "deck" ? (above.find((outer) => outer.kind === "package")?.name ?? null) : null,
    deckIds: node.deckIds,
    decks: [...names.values()],
  };
}
