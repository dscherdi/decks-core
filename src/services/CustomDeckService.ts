import type {
  CustomDeck,
  CustomDeckGroup,
  CustomDeckType,
  DeckStats,
  FilterDefinition,
} from "../database/types";
import type { IDatabaseService } from "../database/DatabaseService.interface";
import { SQL_QUERIES } from "../database/schemas";
import { generateCustomDeckId } from "../utils/hash";
import { compileFilter, type FilterCompileOptions } from "./FilterEngine";

export class CustomDeckService {
  private filterCompileOptions: FilterCompileOptions = {};

  constructor(private db: IDatabaseService) {}

  setFilterCompileOptions(options: FilterCompileOptions): void {
    this.filterCompileOptions = options;
  }

  async createCustomDeck(name: string): Promise<CustomDeck> {
    return this.create(name, 'manual', null);
  }

  async createFilterDeck(name: string, filterDefinition: FilterDefinition): Promise<CustomDeck> {
    return this.create(name, 'filter', JSON.stringify(filterDefinition));
  }

  private async create(
    name: string,
    deckType: CustomDeckType,
    filterDefinition: string | null,
  ): Promise<CustomDeck> {
    const existing = await this.db.getCustomDeckByName(name);
    if (existing) {
      throw new Error(`A custom deck named "${name}" already exists`);
    }
    const id = await this.newDeckId(name);
    await this.db.executeSql(SQL_QUERIES.RELEASE_DELETED_CUSTOM_DECK_NAME, [name, id]);
    const createdId = await this.db.createCustomDeck(name, deckType, filterDefinition, id);
    const deck = await this.db.getCustomDeckById(createdId);
    if (!deck || deck.name !== name) {
      throw new Error(`Failed to create ${deckType === 'filter' ? 'filter' : 'custom'} deck`);
    }
    // A revived deleted deck starts without its old cards.
    if (deckType === 'manual') await this.db.removeAllCardsFromCustomDeck(createdId);
    return deck;
  }

  // The name's hash, unless a renamed deck still holds that id.
  private async newDeckId(name: string): Promise<string> {
    const id = generateCustomDeckId(name);
    const live = await this.db.querySql(SQL_QUERIES.IS_CUSTOM_DECK_ID_LIVE, [id]);
    return live.length > 0 ? generateCustomDeckId(`${name}\u0000${new Date().toISOString()}`) : id;
  }

  async updateFilter(id: string, filterDefinition: FilterDefinition): Promise<void> {
    const deck = await this.db.getCustomDeckById(id);
    if (!deck) {
      throw new Error("Custom deck not found");
    }
    if (deck.deckType !== 'filter') {
      throw new Error("Cannot set filter on a manual deck");
    }
    await this.db.updateCustomDeck(id, { filterDefinition: JSON.stringify(filterDefinition) });
  }

  async previewFilter(filterDefinition: FilterDefinition): Promise<number> {
    const compiled = compileFilter(filterDefinition, this.filterCompileOptions);
    const from = compiled.requiresDeckJoin
      ? "flashcards f JOIN decks d ON f.deck_id = d.id"
      : "flashcards f";
    const sql = `SELECT COUNT(*) FROM ${from} WHERE ${compiled.whereClause}`;
    const results = await this.db.querySql(sql, compiled.params);
    const row = results[0] as (string | number | null)[];
    return (row?.[0] as number) ?? 0;
  }

  async deleteCustomDeck(id: string): Promise<void> {
    await this.db.deleteCustomDeck(id);
  }

  async renameCustomDeck(id: string, newName: string): Promise<void> {
    const existing = await this.db.getCustomDeckByName(newName);
    if (existing && existing.id !== id) {
      throw new Error(`A custom deck named "${newName}" already exists`);
    }
    await this.db.executeSql(SQL_QUERIES.RELEASE_DELETED_CUSTOM_DECK_NAME, [newName, id]);
    await this.db.updateCustomDeck(id, { name: newName });
  }

  async addFlashcards(customDeckId: string, flashcardIds: string[]): Promise<void> {
    const deck = await this.db.getCustomDeckById(customDeckId);
    if (deck?.deckType === 'filter') {
      throw new Error("Cannot manually add cards to a filter deck");
    }
    await this.db.addCardsToCustomDeck(customDeckId, flashcardIds);
  }

  async removeFlashcards(customDeckId: string, flashcardIds: string[]): Promise<void> {
    const deck = await this.db.getCustomDeckById(customDeckId);
    if (deck?.deckType === 'filter') {
      throw new Error("Cannot manually remove cards from a filter deck");
    }
    await this.db.removeCardsFromCustomDeck(customDeckId, flashcardIds);
  }

  async getAllCustomDecks(): Promise<CustomDeck[]> {
    return this.db.getAllCustomDecks();
  }

  async getAllCustomDeckGroups(): Promise<CustomDeckGroup[]> {
    const customDecks = await this.db.getAllCustomDecks();
    const groups: CustomDeckGroup[] = [];

    for (const deck of customDecks) {
      const flashcardIds = await this.db.getFlashcardIdsForCustomDeck(deck.id);
      groups.push({
        type: 'custom',
        id: deck.id,
        name: deck.name,
        deckType: deck.deckType,
        filterDefinition: deck.filterDefinition,
        flashcardIds,
        lastReviewed: deck.lastReviewed,
        created: deck.created,
        modified: deck.modified,
      });
    }

    return groups;
  }

  async getCustomDeckStats(customDeckId: string): Promise<DeckStats> {
    const [newCount, dueCount, totalCount] = await Promise.all([
      this.db.countNewCardsCustomDeck(customDeckId),
      this.db.countDueCardsCustomDeck(customDeckId),
      this.db.countTotalCardsCustomDeck(customDeckId),
    ]);

    return {
      deckId: customDeckId,
      newCount,
      dueCount,
      totalCount,
      matureCount: 0,
    };
  }

  async getAllCustomDeckStats(): Promise<Map<string, DeckStats>> {
    const customDecks = await this.db.getAllCustomDecks();
    const statsMap = new Map<string, DeckStats>();

    for (const deck of customDecks) {
      const stats = await this.getCustomDeckStats(deck.id);
      statsMap.set(deck.id, stats);
    }

    return statsMap;
  }
}
