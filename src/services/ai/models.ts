import type { AiProviderId } from "./types";

export interface AiModelOption {
  id: string;
  name: string;
}

// Default origin of the hosted Decks Pro proxy; an empty baseUrl in settings
// falls back to this.
export const DECKS_PRO_DEFAULT_BASE_URL =
  "https://decks-backend.dscherdil.workers.dev";

// Public website: sign-in, subscription management, and the client link flow.
export const DECKS_PRO_SITE_URL = "https://decksmd.app";

/** What a hosted request for cards or a rewrite is named. Saved in settings and sessions, so the value stays. */
export const DECKS_PRO_MODEL = "decks-tier-fast";

// Curated model lists offered in the settings model picker. Hosted providers
// surface these as a dropdown; the local (openai-compatible) provider uses a
// free-text field since its model ids depend on the running server.
export const PROVIDER_MODELS: Record<AiProviderId, AiModelOption[]> = {
  openai: [
    { id: "gpt-5.5", name: "GPT-5.5" },
    { id: "gpt-5.5-pro", name: "GPT-5.5 Pro" },
    { id: "gpt-5.4", name: "GPT-5.4" },
    { id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
  ],
  claude: [
    { id: "claude-opus-4-8", name: "Claude 4.8 Opus" },
    { id: "claude-sonnet-4-6", name: "Claude 4.6 Sonnet" },
    { id: "claude-haiku-4-5-20251001", name: "Claude 4.5 Haiku" },
  ],
  gemini: [
    { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro" },
    { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
    { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash-Lite" },
  ],
  "openai-compatible": [],
  // The hosted provider has one option.
  "decks-pro": [{ id: DECKS_PRO_MODEL, name: "DecksMD Pro" }],
};

// The names of the other jobs the backend does.

/** Pages of a PDF or a photo as text. */
export const DECKS_OCR = "decks-ocr";
/** Image-occlusion masks. */
export const DECKS_OCCLUSION = "decks-occlusion";
/** What a source holds, for coverage. */
export const DECKS_CONCEPTS = "decks-concepts";
/** A long document in brief. */
export const DECKS_DOCUMENT_MAP = "decks-document-map";
/** Finished cards looked over, with their source. */
export const DECKS_CARD_REVIEW = "decks-card-review";
/** A question about the sources. */
export const DECKS_CHAT = "decks-chat";
/** Exam answers judged by meaning. */
export const DECKS_GRADE = "decks-grade";
/** A source's parts or a question, for search. */
export const DECKS_EMBED = "decks-embed";
/** Cards matched to concepts. */
export const DECKS_CONCEPT_MAP = "decks-concept-map";
/** Card pairs that may ask the same. */
export const DECKS_OVERLAP = "decks-overlap";
