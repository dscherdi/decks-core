import type { DeckProfile, DeckTemplate } from "../../../database/types";
import { hash64 } from "../../../utils/hash";
import { FlashcardParser } from "../../FlashcardParser";
import { parseTemplateFile } from "../../templates/TemplateFileParser";
import type { DirectoryCardContent } from "../../directory/deck-db";
import { buildDirectoryCards, rewriteVaultEmbeds, type PackableCard } from "../../directory/export";
import { directoryPackageRef, isValidDirectorySlug, slugifyDirectoryTitle } from "../../directory/ids";
import { MAX_PACKAGE_DECKS, type DpkgMediaEntry, type DpkgPublisher } from "../../directory/manifest";
import type { DirectoryMediaRef } from "../../directory/media-refs";
import { parsedCardIds, type OwnPackageDeck, type OwnPackageInput } from "../../directory/own-package";
import { carriedProfiles } from "../../directory/profiles";
import { AnkiDeckRenderer, type AnkiRenderedDeck } from "./AnkiDeckRenderer";
import type { AnkiTemplateFile } from "./AnkiTemplateExporter";
import type { AnkiParsedCard } from "./AnkiTypes";

export interface AnkiLibraryOptions {
  /** The package's name, such as the file's or the only top-level deck's. */
  title: string;
  publisher: DpkgPublisher;
  /** Stays the same across exports of one collection, so a re-import updates its package. */
  collectionKey: string;
  /** Its study settings travel with the package. */
  profile: DeckProfile | null;
  /** Stored media by Anki file name. */
  media: ReadonlyMap<string, DpkgMediaEntry>;
  generator: string;
}

/** One package of an Anki import, and the Anki cards its history comes from. */
export interface AnkiLibraryPackage {
  input: OwnPackageInput;
  ref: string;
  ankiCards: AnkiParsedCard[];
  /** Embeds whose file the import did not have. */
  unresolved: string[];
}

// Rendered and read back at one level, as a note import would be at its profile's.
const HEADER_LEVEL = 2;
const MAX_KEY_LENGTH = 72;
const PATH_SEPARATOR = " › ";

function segments(deckName: string): string[] {
  return deckName.split("::").map((part) => part.trim()).filter((part) => part.length > 0);
}

/** The segments every deck path starts with. */
function commonPrefix(paths: string[][]): string[] {
  if (paths.length === 0) return [];
  const out: string[] = [];
  for (let i = 0; paths.every((path) => i < path.length && path[i] === paths[0][i]); i++) out.push(paths[0][i]);
  return out;
}

/** A package's name from its decks: the one top-level deck, else the file's name. */
export function ankiLibraryTitle(deckNames: readonly string[], fileName: string): string {
  const tops = new Set(deckNames.map((name) => segments(name)[0] ?? "").filter((top) => top.length > 0));
  if (tops.size === 1) return [...tops][0];
  const base = fileName.replace(/\.(apkg|colpkg)$/i, "").trim();
  return base || "Anki";
}

function ankiSlug(title: string, collectionKey: string, part: number): string {
  const base = slugifyDirectoryTitle(title).slice(0, 60).replace(/-+$/g, "") || "anki";
  const slug = `${base}-${hash64(`anki-library:${collectionKey}:${title}`).slice(0, 6)}`;
  return part === 0 ? slug : `${slug}-${part + 1}`;
}

function deckKey(path: string[], used: Set<string>): string {
  const base = slugifyDirectoryTitle(path.join(" ")).slice(0, MAX_KEY_LENGTH).replace(/-+$/g, "") || "deck";
  let key = base;
  for (let n = 2; used.has(key) || !isValidDirectorySlug(key); n++) key = `${base}-${n}`;
  used.add(key);
  return key;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The templates the cards bind to, with their media pointed at the package. */
function packageTemplates(
  files: readonly AnkiTemplateFile[],
  cards: readonly DirectoryCardContent[],
  resolve: (linkpath: string) => DirectoryMediaRef | null,
  unresolved: Set<string>
): DeckTemplate[] {
  const used = new Set(cards.flatMap((card) => card.tags.map((tag) => tag.toLowerCase())));
  const out: DeckTemplate[] = [];
  for (const file of files) {
    if (!used.has(file.tag.toLowerCase())) continue;
    const set = parseTemplateFile(file.content);
    if (!set?.front) continue;
    const media = (text: string): string => {
      const result = rewriteVaultEmbeds(text, resolve);
      result.unresolved.forEach((path) => unresolved.add(path));
      return result.text;
    };
    out.push({
      id: file.relativePath.replace(/\.md$/i, ""),
      sourceFile: "",
      tags: [`#${file.tag}`],
      frontTemplate: media(set.front.template),
      frontType: set.front.engine,
      backTemplate: media(set.back?.template ?? ""),
      backType: set.back?.engine ?? "md",
      notesTemplate: set.notes ? media(set.notes.template) : null,
      notesType: set.notes?.engine ?? null,
      created: "",
      modified: "",
    });
  }
  return out;
}

/** A rendered deck read back as a note sync would, with the owner ids its cards get. */
function readDeck(deck: AnkiRenderedDeck): PackableCard[] {
  const parsed = FlashcardParser.parseInNoteOrder(deck.content, { headerLevels: [HEADER_LEVEL], cloze: true, exam: false });
  const ids = parsedCardIds(parsed);
  return parsed.map((card, index) => ({
    id: ids[index],
    type: card.type,
    front: card.front,
    back: card.back,
    notes: card.notes,
    breadcrumb: card.breadcrumb,
    tags: card.tags,
    hint: card.hint ?? "",
    clozeText: card.clozeText ?? null,
    clozeOrder: card.clozeOrder ?? null,
    templateRow: card.templateRow ?? null,
  }));
}

/**
 * Library packages from an Anki collection: one per import, each Anki deck a deck of it, numbered
 * packages past the deck limit. Ids derive from the id a note import gives, so history maps alike.
 */
export function planAnkiLibraryPackages(
  cards: AnkiParsedCard[],
  templateFiles: readonly AnkiTemplateFile[],
  options: AnkiLibraryOptions
): AnkiLibraryPackage[] {
  const rendered = AnkiDeckRenderer.render(cards, "anki", HEADER_LEVEL, false).sort((a, b) =>
    a.deckName.localeCompare(b.deckName)
  );
  const prefix = commonPrefix(rendered.map((deck) => segments(deck.deckName)));
  const lookup = (linkpath: string): DpkgMediaEntry | undefined =>
    options.media.get(linkpath) ?? options.media.get(basename(linkpath));

  const packages: AnkiLibraryPackage[] = [];
  for (let part = 0; part * MAX_PACKAGE_DECKS < rendered.length; part++) {
    const chunk = rendered.slice(part * MAX_PACKAGE_DECKS, (part + 1) * MAX_PACKAGE_DECKS);
    const title = part === 0 ? options.title : `${options.title} (${part + 1})`;
    const slug = ankiSlug(options.title, options.collectionKey, part);
    const ref = directoryPackageRef(options.publisher.id, slug);
    const media = new Map<string, DpkgMediaEntry>();
    const resolve = (linkpath: string): DirectoryMediaRef | null => {
      const entry = lookup(linkpath);
      if (entry) media.set(entry.sha256, entry);
      return entry ? { sha256: entry.sha256, ext: entry.ext } : null;
    };

    const seen = new Set<string>();
    const keys = new Set<string>();
    const unresolved = new Set<string>();
    const decks: OwnPackageDeck[] = [];
    const ankiCards: AnkiParsedCard[] = [];
    for (const deck of chunk) {
      const built = buildDirectoryCards(ref, readDeck(deck), resolve, { templateCells: true });
      built.unresolved.forEach((path) => unresolved.add(path));
      // A card held twice, in two decks or twice in one, stays once (in the first), as a note import keeps it.
      const own = built.cards.filter((card) => !seen.has(card.id) && Boolean(seen.add(card.id)));
      if (own.length === 0) continue;
      const path = segments(deck.deckName);
      const relative = path.slice(prefix.length);
      decks.push({
        key: chunk.length === 1 ? "" : deckKey(path, keys),
        title: chunk.length === 1 ? title : relative.length > 0 ? relative.join(PATH_SEPARATOR) : path[path.length - 1] ?? title,
        cards: own,
        profile: null,
      });
      ankiCards.push(...deck.cards);
    }
    if (decks.length === 0) continue;
    // A chunk left with one deck after empty ones dropped takes the package's own key.
    if (decks.length === 1) decks[0] = { ...decks[0], key: "", title };

    const packaged = packageTemplates(templateFiles, decks.flatMap((deck) => deck.cards), resolve, unresolved);
    const profile = options.profile;
    const carried = profile ? carriedProfiles(decks.map((deck) => ({ key: deck.key, profile }))) : null;
    packages.push({
      ref,
      ankiCards,
      unresolved: [...unresolved],
      input: {
        publisher: options.publisher,
        slug,
        title,
        origin: "anki",
        decks: decks.map((deck) => ({ ...deck, profile: carried?.byDeck.get(deck.key) ?? null })),
        templates: packaged,
        media: [...media.values()],
        profiles: carried?.profiles ?? [],
        generator: options.generator,
      },
    });
  }
  return packages;
}
