import { parseHeaderLevels, type DeckProfile, type DeckWithProfile } from "./types";
import { isDirectoryDeckPath } from "../services/directory/ids";
import type { ParseOptions } from "../services/FlashcardParser";
import { reverseTagFrom, type ReverseTagSettings } from "../utils/reverse-tag";
import { inlineDelimitersFrom, type InlineDelimiterSettings } from "../utils/inline-cards";

type ParsingFields = Pick<DeckProfile, "headerLevel" | "extraHeaderLevels" | "clozeEnabled" | "examEnabled" | "inlineCardsEnabled">;

/** The profile settings that decide which cards a note parses into. */
export function profileParsingKey(profile: ParsingFields): string {
  const levels = [...parseHeaderLevels(profile)].sort((a, b) => a - b);
  return JSON.stringify({
    levels,
    cloze: profile.clozeEnabled,
    exam: profile.examEnabled ?? false,
    inline: profile.inlineCardsEnabled ?? false,
  });
}

/** Whether an edit from `before` to `after` changes how the profile's notes parse. */
export function profileParsingChanged(before: ParsingFields, after: ParsingFields): boolean {
  return profileParsingKey(before) !== profileParsingKey(after);
}

/** How a note under this profile is read, with the global reverse tag, and the delimiters when inline cards are on. */
export function parseOptionsFor(
  profile: ParsingFields,
  parsing: (InlineDelimiterSettings & ReverseTagSettings) | undefined,
  extras: { fileTitle?: string; baseTag?: string } = {}
): ParseOptions {
  return {
    headerLevels: parseHeaderLevels(profile),
    fileTitle: extras.fileTitle,
    cloze: profile.clozeEnabled,
    exam: profile.examEnabled ?? false,
    ...(profile.inlineCardsEnabled ? { inline: inlineDelimitersFrom(parsing) } : {}),
    baseTag: extras.baseTag ?? parsing?.deckTag,
    reverseTag: reverseTagFrom({ reverseTag: parsing?.reverseTag, deckTag: extras.baseTag ?? parsing?.deckTag }),
  };
}

/**
 * Note decks whose parsing settings differ between two snapshots, after a profile was
 * edited, assigned or deleted. Their notes are unchanged, so only a forced parse picks it up.
 */
export function decksWithChangedParsing(
  before: readonly DeckWithProfile[],
  after: readonly DeckWithProfile[]
): DeckWithProfile[] {
  const previous = new Map(before.map((deck) => [deck.id, profileParsingKey(deck.profile)]));
  return after.filter((deck) => {
    const key = previous.get(deck.id);
    return key !== undefined && key !== profileParsingKey(deck.profile) && !isDirectoryDeckPath(deck.filepath);
  });
}
