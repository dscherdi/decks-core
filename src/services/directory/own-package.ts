import { CURRENT_SCHEMA_VERSION } from "../../database/schema-version";
import type { DeckTemplate, FlashcardType } from "../../database/types";
import type { ParsedFlashcard } from "../FlashcardParser";
import { contentCardId, type RawDatabase } from "../FlashcardSynchronizer";
import { cardIdForKey, isIdKey } from "../../utils/anchors";
import { identityOf, wideContentId, type IdentityFields } from "../../utils/content-identity";
import { dpkgFormatVersion, packageCards, type DirectoryCardContent, type DirectoryPackageContent } from "./deck-db";
import { getDirectoryDeck, isOwnDirectoryPackage, materialiseDirectoryDeck, storeDirectoryDeck } from "./DirectoryStore";
import { directoryDeckId, directoryPackageRef } from "./ids";
import { findForeignCardIds, type DpkgImportResult } from "./import";
import {
  DpkgError,
  parseDpkgManifest,
  type DpkgManifest,
  type DpkgMediaEntry,
  type DpkgOrigin,
  type DpkgProfile,
  type DpkgPublisher,
} from "./manifest";

/** One deck of a package the user's own import builds; a single deck's key is empty. */
export interface OwnPackageDeck {
  key: string;
  title: string;
  cards: DirectoryCardContent[];
  /** Key of the carried profile it studies with. */
  profile: string | null;
}

/** Everything an own package holds; plain data, so it can cross to a database worker. */
export interface OwnPackageInput {
  publisher: DpkgPublisher;
  slug: string;
  title: string;
  origin: DpkgOrigin;
  decks: OwnPackageDeck[];
  templates: DeckTemplate[];
  /** The stored media files the cards embed. */
  media: DpkgMediaEntry[];
  profiles: DpkgProfile[];
  generator: string;
}

// An own package has no archive; the manifest still needs a well-formed hash.
const NO_ARCHIVE_SHA256 = "0".repeat(64);

function contentOf(input: OwnPackageInput): DirectoryPackageContent {
  return {
    decks: input.decks.map((deck) => ({
      key: deck.key,
      name: deck.title,
      fileTags: [],
      cards: deck.cards.map((card, position) => ({ ...card, position })),
    })),
    templates: input.templates,
  };
}

/** The manifest an own package is stored with, checked by the same parser every install uses. */
export function ownPackageManifest(input: OwnPackageInput, version: number, now: string): DpkgManifest {
  const content = contentOf(input);
  const cards = packageCards(content);
  const typeCounts: Partial<Record<FlashcardType, number>> = {};
  for (const card of cards) typeCounts[card.type] = (typeCounts[card.type] ?? 0) + 1;
  const manifest: DpkgManifest = {
    formatVersion: dpkgFormatVersion(content),
    schemaVersion: CURRENT_SCHEMA_VERSION,
    publisher: input.publisher,
    slug: input.slug,
    version,
    title: input.title,
    description: "",
    language: "",
    subject: "",
    topic: "",
    level: "",
    tags: [],
    license: "",
    cardCount: cards.length,
    typeCounts,
    media: input.media,
    dbSha256: NO_ARCHIVE_SHA256,
    createdAt: now,
    generator: input.generator,
    decks: input.decks.map((deck) => ({
      key: deck.key,
      title: deck.title,
      cardCount: deck.cards.length,
      exam: null,
      profile: deck.profile,
    })),
    profiles: input.profiles,
    origin: input.origin,
  };
  return parseDpkgManifest(JSON.stringify(manifest));
}

/**
 * Store a package built on this device straight into the library tables and build its working
 * rows, as an install does. A package of the same name the user made before is replaced.
 */
export function storeOwnPackage(db: RawDatabase, input: OwnPackageInput, now: string): DpkgImportResult {
  const ref = directoryPackageRef(input.publisher.id, input.slug);
  const deckId = directoryDeckId(ref);
  const previous = getDirectoryDeck(db, deckId);
  if (previous && previous.removedAt === null && !isOwnDirectoryPackage(previous)) {
    throw new DpkgError("invalid_deck", "A package with this name is already installed");
  }
  const content = contentOf(input);
  const ids = packageCards(content).map((card) => card.id);
  if (new Set(ids).size !== ids.length) throw new DpkgError("invalid_deck", "The package repeats a card id");
  const manifest = ownPackageManifest(input, (previous?.version ?? 0) + 1, now);
  const foreign = findForeignCardIds(db, ref, ids);
  if (foreign.length > 0) {
    throw new DpkgError("invalid_deck", `The package reuses ${foreign.length} card id(s) of another deck`);
  }
  storeDirectoryDeck(db, { manifest, content, archiveSha256: "", now });
  const record = getDirectoryDeck(db, deckId);
  if (!record) throw new DpkgError("invalid_deck", "The deck could not be stored");
  return { deckId, manifest, previous, sync: materialiseDirectoryDeck(db, record, now) };
}

function identityFields(card: ParsedFlashcard): IdentityFields {
  return {
    front: card.front,
    back: card.back,
    breadcrumb: card.breadcrumb,
    clozeText: card.clozeText ?? null,
    clozeOrder: card.clozeOrder ?? null,
    sourceNodeId: card.sourceNodeId ?? null,
    edgeId: card.edgeId ?? null,
  };
}

/**
 * The ids a sync gives one note's parsed cards: a token's id, else the content id; a different
 * card on a taken content id moves to its wide id. Identical cards share one id.
 */
export function parsedCardIds(cards: readonly ParsedFlashcard[]): string[] {
  const carried = new Set<string>();
  const resolved = cards.map((card) => {
    let id = card.fixedId ?? contentCardId(card);
    let anchored = card.fixedId !== undefined;
    const tokenId = !anchored && card.anchorKey && isIdKey(card.anchorKey) ? cardIdForKey(card.anchorKey) : null;
    if (tokenId && !carried.has(tokenId)) {
      id = tokenId;
      anchored = true;
    }
    if (anchored) carried.add(id);
    const fields = identityFields(card);
    return { id, anchored, fields, identity: identityOf(id, fields) };
  });
  const claimants = new Map<string, typeof resolved>();
  for (const card of resolved) claimants.set(card.id, [...(claimants.get(card.id) ?? []), card]);
  for (const [id, group] of claimants) {
    if (group.length < 2 || group.every((card) => card.identity === group[0].identity)) continue;
    const keeper = group.find((card) => card.anchored) ?? group[0];
    for (const card of group) {
      if (card.identity !== keeper.identity && !card.anchored) card.id = wideContentId(id, card.fields);
    }
  }
  return resolved.map((card) => card.id);
}
