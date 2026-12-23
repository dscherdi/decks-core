import type { Deck } from "../database/types";
import { I18n } from "../i18n/I18n";
import { directoryDeckKeyFromPath, directoryPackageRefFromPath, isDirectoryDeckPath } from "../services/directory/ids";
import { ancestorTags, studyTagsFor, type TagScopeOptions } from "./deck-tags";
import type { TreeNode } from "./deck-tree";
import type { StatisticsSelection } from "../services/statistics-scope";
import { naturalCompare } from "./string";

/** What a statistics scope covers: everything, a section, a folder, a tag, an installed package, one deck or a custom deck. */
export type ScopeKind = "all" | "section" | "folder" | "tag" | "package" | "deck" | "custom";

export const ALL_SCOPE = "all";

export interface ScopeNode {
  /** "all", "section:files|tags|custom|directory", "folder:<path>", "tag:#a/b", "pkg:<ref>", "deck:<id>" or "custom:<id>". */
  scope: string;
  kind: ScopeKind;
  /** Last path segment for folders and tags. */
  name: string;
  /** Every deck the scope covers, each once; none for a custom deck, which selects cards. */
  deckIds: string[];
  cards: number;
  /** Folders, tags and packages first, then decks; each in natural order. */
  children: ScopeNode[];
}

export interface ScopeTreeInput {
  decks: readonly Pick<Deck, "id" | "name" | "filepath" | "tag" | "fileTags">[];
  cardCounts: ReadonlyMap<string, number>;
  tagScope: TagScopeOptions;
  /** Installed package names by package ref. */
  directoryTitles?: ReadonlyMap<string, string>;
  /** Custom decks with the number of cards each selects. */
  customDecks?: readonly { id: string; name: string; cards: number }[];
}

interface Draft {
  node: ScopeNode;
  ids: Set<string>;
  byKey: Map<string, Draft>;
}

function draft(scope: string, kind: ScopeKind, name: string): Draft {
  return { node: { scope, kind, name, deckIds: [], cards: 0, children: [] }, ids: new Set(), byKey: new Map() };
}

function child(parent: Draft, key: string, make: () => Draft): Draft {
  let found = parent.byKey.get(key);
  if (!found) {
    found = make();
    parent.byKey.set(key, found);
  }
  return found;
}

function deckLeaf(deck: Pick<Deck, "id" | "name">): Draft {
  const leaf = draft(`deck:${deck.id}`, "deck", deck.name);
  leaf.ids.add(deck.id);
  return leaf;
}

const BRANCH_FIRST: Record<ScopeKind, number> = { all: 0, section: 0, folder: 0, tag: 0, package: 0, deck: 1, custom: 1 };

function finish(d: Draft, cardCounts: ReadonlyMap<string, number>): ScopeNode {
  const kids = [...d.byKey.values()].map((k) => finish(k, cardCounts));
  for (const kid of kids) for (const id of kid.deckIds) d.ids.add(id);
  if (d.node.kind !== "all") {
    kids.sort((a, b) => BRANCH_FIRST[a.kind] - BRANCH_FIRST[b.kind] || naturalCompare(a.name, b.name));
  }
  const deckIds = [...d.ids];
  const cards = d.node.kind === "custom" ? d.node.cards : deckIds.reduce((n, id) => n + (cardCounts.get(id) ?? 0), 0);
  return { ...d.node, deckIds, cards, children: kids };
}

/**
 * The tree the statistics picker browses: Files by folder, Tags by nested tag
 * (a deck counts under every tag it studies by, and their parents) and Directory by package.
 */
export function buildScopeTree(input: ScopeTreeInput): ScopeNode {
  const t = I18n.t.deckList;
  const root = draft(ALL_SCOPE, "all", I18n.t.statistics.allDecks);
  const files = draft("section:files", "section", t.tabFiles);
  const tags = draft("section:tags", "section", t.tabTags);
  const directory = draft("section:directory", "section", t.tabDirectory);
  const custom = draft("section:custom", "section", t.tabCustom);
  for (const deck of input.customDecks ?? []) {
    const leaf = draft(`custom:${deck.id}`, "custom", deck.name);
    leaf.node.cards = deck.cards;
    custom.byKey.set(leaf.node.scope, leaf);
  }

  for (const deck of input.decks) {
    if (isDirectoryDeckPath(deck.filepath)) {
      const ref = directoryPackageRefFromPath(deck.filepath) ?? "";
      const parent =
        directoryDeckKeyFromPath(deck.filepath) === ""
          ? directory
          : child(directory, `pkg:${ref}`, () => draft(`pkg:${ref}`, "package", input.directoryTitles?.get(ref) ?? ref));
      parent.byKey.set(`deck:${deck.id}`, deckLeaf(deck));
      continue;
    }

    const slash = deck.filepath.lastIndexOf("/");
    let folder = files;
    let path = "";
    for (const segment of slash > 0 ? deck.filepath.slice(0, slash).split("/") : []) {
      path = path ? `${path}/${segment}` : segment;
      const scope = `folder:${path}`;
      folder = child(folder, scope, () => draft(scope, "folder", segment));
    }
    folder.byKey.set(`deck:${deck.id}`, deckLeaf(deck));

    for (const studyTag of studyTagsFor(deck, input.tagScope)) {
      let tag = tags;
      for (const ancestor of ancestorTags(studyTag)) {
        const scope = `tag:${ancestor}`;
        tag = child(tag, scope, () => draft(scope, "tag", ancestor.slice(ancestor.lastIndexOf("/") + 1).replace(/^#/, "")));
      }
      tag.byKey.set(`deck:${deck.id}`, deckLeaf(deck));
    }
  }

  for (const section of [files, tags, custom, directory]) {
    if (section.byKey.size > 0) root.byKey.set(section.node.scope, section);
  }
  return finish(root, input.cardCounts);
}

/** The tree with only the decks `keep` names, without custom decks and branches left empty. */
export function keepScopeDecks(root: ScopeNode, keep: (deckId: string) => boolean): ScopeNode {
  const cards = new Map<string, number>();
  const walk = (node: ScopeNode): ScopeNode => {
    const children: ScopeNode[] = [];
    const deckIds = new Set<string>();
    for (const kid of node.children) {
      if (kid.kind === "custom") continue;
      if (kid.kind === "deck") {
        if (!kid.deckIds.every(keep)) continue;
        kid.deckIds.forEach((id) => cards.set(id, kid.cards));
        children.push(kid);
      } else {
        const kept = walk(kid);
        if (kept.children.length === 0) continue;
        children.push(kept);
      }
      children[children.length - 1].deckIds.forEach((id) => deckIds.add(id));
    }
    return { ...node, children, deckIds: [...deckIds], cards: [...deckIds].reduce((sum, id) => sum + (cards.get(id) ?? 0), 0) };
  };
  return walk(root);
}

/** The node a scope string names, found depth-first; null once it no longer exists. */
export function findScope(root: ScopeNode, scope: string): ScopeNode | null {
  return scopeTrail(root, scope)?.node ?? null;
}

/** The node and the branches above it (root excluded), at its first place in the tree. */
export function scopeTrail(root: ScopeNode, scope: string): { node: ScopeNode; above: ScopeNode[] } | null {
  if (root.scope === scope) return { node: root, above: [] };
  const above: ScopeNode[] = [];
  const walk = (node: ScopeNode): ScopeNode | null => {
    for (const kid of node.children) {
      if (kid.scope === scope) return kid;
      if (kid.children.length === 0) continue;
      above.push(kid);
      const found = walk(kid);
      if (found) return found;
      above.pop();
    }
    return null;
  };
  const node = walk(root);
  return node ? { node, above } : null;
}

/** The decks a scope covers; every deck when the scope no longer exists, none for a custom deck. */
export function scopeDeckIds(root: ScopeNode, scope: string): string[] {
  return (findScope(root, scope) ?? root).deckIds;
}

/** What the statistics read for a scope: its decks, or the custom deck's cards. */
export function scopeSelection(root: ScopeNode, scope: string): StatisticsSelection {
  const node = findScope(root, scope) ?? root;
  return node.kind === "custom" ? { customDeckId: node.scope.slice("custom:".length) } : node.deckIds;
}

/** A scope's size as shown: cards for a deck or custom deck, the number of decks for anything larger. */
export function scopeSize(node: ScopeNode): { unit: "cards" | "decks"; count: number } {
  if (node.kind === "deck" || node.kind === "custom") return { unit: "cards", count: node.cards };
  if (node.scope === "section:custom") return { unit: "decks", count: node.children.length };
  return { unit: "decks", count: node.deckIds.length };
}

/** A tag by its full path, anything else by its name. */
export function scopeDisplayName(node: ScopeNode): string {
  return node.kind === "tag" ? node.scope.slice("tag:".length) : node.name;
}

/** Where a node lives, as "Files › 00 Inbox": a tag shows only its section, as its name is already the full path. */
export function scopeLocation(root: ScopeNode, scope: string): string {
  const trail = scopeTrail(root, scope);
  if (!trail || trail.above.length === 0) return "";
  const parts = trail.node.kind === "tag" ? trail.above.slice(0, 1) : trail.above;
  return parts.map((node) => (node.kind === "folder" ? node.name : scopeDisplayName(node))).join(" › ");
}

const SEARCH_ORDER: Record<ScopeKind, number> = { all: 0, section: 0, tag: 1, folder: 2, package: 3, deck: 4, custom: 4 };

/** Folders, tags, packages and decks whose name or tag path holds the query, each once; names starting with it first. */
export function searchScopes(root: ScopeNode, query: string, limit = 50): ScopeNode[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const seen = new Set<string>();
  const hits: ScopeNode[] = [];
  const walk = (node: ScopeNode): void => {
    for (const kid of node.children) {
      if (kid.kind !== "section" && !seen.has(kid.scope) && scopeDisplayName(kid).toLowerCase().includes(q)) {
        seen.add(kid.scope);
        hits.push(kid);
      }
      walk(kid);
    }
  };
  walk(root);
  const starts = (node: ScopeNode): number => (node.name.toLowerCase().startsWith(q) ? 0 : 1);
  hits.sort(
    (a, b) => SEARCH_ORDER[a.kind] - SEARCH_ORDER[b.kind] || starts(a) - starts(b) || naturalCompare(scopeDisplayName(a), scopeDisplayName(b))
  );
  return hits.slice(0, limit);
}

/** Each deck's name by id, read off the tree's deck leaves. */
export function deckNamesOf(root: ScopeNode): Map<string, string> {
  const names = new Map<string, string>();
  const walk = (node: ScopeNode): void => {
    for (const kid of node.children) {
      if (kid.kind === "deck") names.set(kid.scope.slice("deck:".length), kid.name);
      else walk(kid);
    }
  };
  walk(root);
  return names;
}

export const RECENT_SCOPES = 3;

/** The recent picks with `scope` moved to the front; "all" is never kept. */
export function rememberScope(recent: readonly string[], scope: string): string[] {
  if (scope === ALL_SCOPE) return [...recent];
  return [scope, ...recent.filter((s) => s !== scope)].slice(0, RECENT_SCOPES);
}

/** The statistics scope a Decks panel row stands for; null for the Custom and Pinned sections. */
export function scopeOfTreeNode(node: Pick<TreeNode, "id" | "kind" | "section" | "fileDeck" | "customDeck">): string | null {
  if (node.kind === "section") return node.section === "files" || node.section === "tags" || node.section === "directory" ? `section:${node.section}` : null;
  if (node.kind === "leaf" && node.fileDeck) return `deck:${node.fileDeck.id}`;
  if (node.kind === "leaf" && node.customDeck) return `custom:${node.customDeck.id}`;
  if (node.id.startsWith("dir:")) return `folder:${node.id.slice("dir:".length)}`;
  if (node.id.startsWith("tag:")) return `tag:#${node.id.slice("tag:".length)}`;
  if (node.id.startsWith("pkg:")) return node.id;
  return null;
}

/** How a picker row names its node: by its own name, its full tag path, or as the whole level. */
export type ScopeRowLabel = "name" | "full" | "everything";

export interface ScopeRow {
  key: string;
  node: ScopeNode;
  label: ScopeRowLabel;
  /** Where the node lives, for rows away from their level; empty otherwise. */
  location: string;
  /** Opens the node's level instead of picking it. */
  opens: boolean;
  strong: boolean;
}

export interface ScopeGroup {
  key: "matches" | "recent" | "choose" | "everything" | "inside";
  rows: ScopeRow[];
}

export interface ScopePickerState {
  /** The opened levels, outermost first; empty for the first level. */
  path: readonly string[];
  query: string;
  recent: readonly string[];
  /** Leaves out "all decks" and a whole section, for a picker that adds one deck, folder, tag or package. */
  parts?: boolean;
}

function pickRow(root: ScopeNode, node: ScopeNode, key: string): ScopeRow {
  return { key, node, label: "full", location: scopeLocation(root, node.scope), opens: false, strong: false };
}

/** The picker's rows: search matches, or recent picks and the sections, or one level with its "everything" row first. */
export function scopePickerGroups(root: ScopeNode, state: ScopePickerState): ScopeGroup[] {
  if (state.query.trim() !== "") {
    return [{ key: "matches", rows: searchScopes(root, state.query).map((node) => pickRow(root, node, node.scope)) }];
  }
  const level = state.path.length > 0 ? findScope(root, state.path[state.path.length - 1]) : null;
  if (!level) {
    const recent = state.recent
      .map((scope) => findScope(root, scope))
      .filter((node): node is ScopeNode => node !== null && node.scope !== ALL_SCOPE && !(state.parts && node.kind === "section"))
      .map((node) => pickRow(root, node, `recent:${node.scope}`));
    const choose: ScopeRow[] = (state.parts ? root.children : [root, ...root.children]).map((node) => ({
      key: node.scope,
      node,
      label: "name",
      location: "",
      opens: node.kind !== "all",
      strong: true,
    }));
    return recent.length > 0 ? [{ key: "recent", rows: recent }, { key: "choose", rows: choose }] : [{ key: "choose", rows: choose }];
  }
  const inside: ScopeGroup = {
    key: "inside",
    rows: level.children.map((node) => ({
      key: node.scope,
      node,
      label: "name",
      location: "",
      opens: node.kind !== "deck" && node.kind !== "custom" && node.children.length > 0,
      strong: false,
    })),
  };
  // Custom decks select cards and cannot be read together, so their section only lists them.
  if (level.scope === "section:custom" || (state.parts && level.kind === "section")) return [inside];
  return [
    { key: "everything", rows: [{ key: `every:${level.scope}`, node: level, label: "everything", location: "", opens: false, strong: true }] },
    inside,
  ];
}

/** The levels to open so the picker starts beside the current pick. */
export function scopePickerPath(root: ScopeNode, scope: string): string[] {
  if (scope === ALL_SCOPE) return [];
  return scopeTrail(root, scope)?.above.map((node) => node.scope) ?? [];
}
