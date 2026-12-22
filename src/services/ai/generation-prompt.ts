import type { RefactorImage } from "./types";
import { serializeCards } from "./card-markdown";
import type { ChunkContext } from "./document-context";
import {
  CARD_DELIMITER,
  MCQ_FORMAT,
  MCQ_OPTION_RULES,
  SCENARIO_FORMAT,
  COVERED_MARKER,
  CONTINUE_TRIGGER,
  REFINE_TRIGGER,
  DECKS_OVERVIEW,
  DEDUP_RULE,
  generationFormat,
} from "./prompts";

export { CARD_DELIMITER, COVERED_MARKER };

/** A single AI-generated flashcard (front/back, with optional notes). */
export interface GeneratedCard {
  front: string;
  back: string;
  notes: string;
  /** 1-based index of the source section, on cards stored by earlier versions. */
  section?: number;
  /** The source page this came from. */
  page?: number;
}

export interface GenerateRequest {
  /** The user's generation instruction (topic, count, constraints). */
  prompt: string;
  /** Expanded source material (note text, etc.) to ground the generation. */
  sourceContext?: string;
  /** Image attachments to use as source (requires a vision-capable model). */
  images?: RefactorImage[];
  /**
   * Cards already produced for this source, fed back as an assistant turn so an
   * iterative batch continues without duplicates. Omit/empty on the first batch.
   */
  generatedSoFar?: GeneratedCard[];
  /** The round a refining instruction replaces. The reply rewrites these cards
   *  rather than adding to them. */
  refining?: GeneratedCard[];
  /** When true, the built messages + raw response are attached for debugging. */
  debug?: boolean;
  /** Optional routing-category hint forwarded to the backend (Decks Pro). */
  category?: string;
  /** What to generate. Omitted or "basic" produces ordinary flashcards. */
  cardType?: GenerationForm;
  /** What a part of a long document is told about the rest of it; hosted provider only. */
  context?: ChunkContext;
}

/** What a generated card is: an ordinary flashcard or an exam question. */
export type GeneratedCardType = "basic" | "mcq";

/** What a run asks for. A scenario's card is a question card holding several questions. */
export type GenerationForm = GeneratedCardType | "scenario";

/** The kind of card a run of this form makes. */
export function cardTypeOfForm(form: GenerationForm | undefined): GeneratedCardType {
  return form === "mcq" || form === "scenario" ? "mcq" : "basic";
}

/** The system prompt for a bring-your-own-key run of this form. */
function systemFor(form: GenerationForm | undefined): string {
  if (form === "mcq") return `${DECKS_OVERVIEW}\n\n${MCQ_FORMAT}\n\n${MCQ_OPTION_RULES}\n\n${generationFormat()}\n\n${DEDUP_RULE}`;
  if (form === "scenario") return `${DECKS_OVERVIEW}\n\n${SCENARIO_FORMAT}\n\n${MCQ_OPTION_RULES}\n\n${generationFormat(true)}\n\n${DEDUP_RULE}`;
  return `${DECKS_OVERVIEW}\n\n${generationFormat()}\n\n${DEDUP_RULE}`;
}

/** How many prior cards a round names as covered; older ones still count for deduplication. */
export const PRIOR_CARD_LIMIT = 60;
const PRIOR_FRONT_CHARS = 200;

/** The prior cards as a list of fronts the model must not repeat, or "" for none. */
export function coveredList(cards: readonly GeneratedCard[] | undefined): string {
  const fronts = (cards ?? [])
    .map((card) => card.front.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(-PRIOR_CARD_LIMIT)
    .map((front) => (front.length > PRIOR_FRONT_CHARS ? `${front.slice(0, PRIOR_FRONT_CHARS - 1)}…` : front));
  if (!fronts.length) return "";
  return `Already covered — do not repeat these:\n${fronts.map((front) => `- ${front}`).join("\n")}`;
}

/**
 * Build the message parts for a generation request as a cache-friendly sequence:
 * a static system prompt, a static first user message (the source notes), and a
 * trailing user message carrying what is already covered, the instruction and the
 * continue trigger. Keeping the source notes in their own static block lets the
 * system+user prefix be cached across batches.
 *
 * When there is no source material the structure degrades to a single user
 * message (the instruction), matching the original prompt-only behaviour.
 */
export function buildGenerationMessages(req: GenerateRequest): {
  system: string;
  user: string;
  priorAssistant?: string;
  followupUser?: string;
} {
  const system = systemFor(req.cardType);
  const source = req.sourceContext?.trim();
  const instruction = req.prompt.trim();
  if (req.refining?.length) {
    return {
      system,
      user: source ? `Here are the source notes:\n\n${source}` : "Here are flashcards to revise.",
      priorAssistant: `Here are the cards to revise:\n\n${serializeCards(req.refining)}`,
      followupUser: `${instruction}\n\n${REFINE_TRIGGER}`,
    };
  }
  const covered = coveredList(req.generatedSoFar);

  if (!source) {
    // No source notes: one message, the covered list ahead of the instruction.
    return { system, user: [covered, instruction || CONTINUE_TRIGGER].filter(Boolean).join("\n\n") };
  }

  const user = `Here are the source notes:\n\n${source}`;
  const followupUser = [covered, instruction, CONTINUE_TRIGGER].filter(Boolean).join("\n\n");
  return { system, user, followupUser };
}
