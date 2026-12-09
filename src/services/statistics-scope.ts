import type { CustomDeck, FilterDefinition } from "../database/types";
import type { SqlJsValue } from "../database/sql-types";
import { compileFilter, type FilterCompileOptions } from "./FilterEngine";

/** What a statistics read covers: these decks (every deck when empty), or one custom deck's cards. */
export type StatisticsSelection = readonly string[] | { readonly customDeckId: string };

/** A selection as SQL over the flashcards table, with the parameters its placeholders take, in order. */
export interface CardScope {
  /** Every card; `on` and `cards` then select them all. */
  all: boolean;
  /** A custom deck's cards rather than whole decks. */
  custom: boolean;
  /** Equal for equal selections. */
  key: string;
  params: SqlJsValue[];
  /** A condition on a flashcards row, under `alias` ("" for the bare table). */
  on(alias: string): string;
  /** The ids of the cards in scope, as a subquery. */
  cards: string;
}

export function isCustomSelection(selection: StatisticsSelection): selection is { readonly customDeckId: string } {
  return !Array.isArray(selection);
}

const column = (alias: string, name: string): string => (alias ? `${alias}.${name}` : name);

/** Decks by id: the same SQL the deck filters always used. */
export function deckScope(deckIds: readonly string[]): CardScope {
  if (deckIds.length === 0) {
    return { all: true, custom: false, key: "", params: [], on: () => "1 = 1", cards: "SELECT id FROM flashcards" };
  }
  const marks = deckIds.map(() => "?").join(",");
  return {
    all: false,
    custom: false,
    key: deckIds.join("\n"),
    params: [...deckIds],
    on: (alias) => `${column(alias, "deck_id")} IN (${marks})`,
    cards: `SELECT id FROM flashcards WHERE deck_id IN (${marks})`,
  };
}

/** A custom deck's cards: its list for a manual deck, its rules for a filter deck; none once it is gone. */
export function customScope(deck: CustomDeck | null, options: FilterCompileOptions): CardScope {
  const select = (cards: string, params: SqlJsValue[]): CardScope => ({
    all: false,
    custom: true,
    key: `custom:${deck?.id ?? ""}`,
    params,
    on: (alias) => `${column(alias, "id")} IN (${cards})`,
    cards,
  });
  if (!deck) return select("SELECT id FROM flashcards WHERE 0", []);
  if (deck.deckType === "filter") {
    if (!deck.filterDefinition) return select("SELECT id FROM flashcards WHERE 0", []);
    const definition = JSON.parse(deck.filterDefinition) as FilterDefinition;
    const compiled = compileFilter(definition, options);
    const from = compiled.requiresDeckJoin ? "flashcards f JOIN decks d ON f.deck_id = d.id" : "flashcards f";
    return select(`SELECT f.id FROM ${from} WHERE ${compiled.whereClause}`, compiled.params);
  }
  return select("SELECT flashcard_id FROM custom_deck_cards WHERE custom_deck_id = ?", [deck.id]);
}
