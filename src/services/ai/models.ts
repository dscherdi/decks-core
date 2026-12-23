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

/** Decks Pro generation tier sentinels (resolved by the backend). */
export const DECKS_TIER_FAST = "decks-tier-fast";
export const DECKS_TIER_QUALITY = "decks-tier-quality";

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
  // Decks Pro has one option: a sentinel that the backend resolves.
  "decks-pro": [{ id: DECKS_TIER_FAST, name: "DecksMD Pro" }],
};

/** Sent by the client for PDF page OCR; the backend resolves it. */
export const DECKS_OCR = "decks-ocr";

/**
 * OCR sentinel for a Decks Pro tier — one value, whatever the tier.
 *
 * Transcription does not vary with the generation tier, so a tier-dependent
 * sentinel only split the page cache: the same PDF re-transcribed, and re-paid
 * for, after switching tier.
 */
export function ocrSentinelForTier(_tier: string): string {
  return DECKS_OCR;
}

/** Sent by the client to find image-occlusion masks; the backend resolves it. */
export const DECKS_OCCLUSION = "decks-occlusion";

/** Sent by the client for the second-pass critique; the backend resolves it. */
export const DECKS_CRITIQUE_FAST = "decks-critique-fast";
export const DECKS_CRITIQUE_QUALITY = "decks-critique-quality";

/** Sent by the client for concept extraction; the backend resolves it. */
export const DECKS_CONCEPTS = "decks-concepts";

/** Sent by the client for a long document in brief; the backend resolves it. */
export const DECKS_DOCUMENT_MAP = "decks-document-map";

/** Sent by the client to compare finished cards with their pages; the backend resolves it. */
export const DECKS_CARD_CHECK = "decks-card-check";

/** Sent by the client to judge the wording and worth of finished cards; the backend resolves it. */
export const DECKS_QUALITY_CHECK = "decks-quality-check";

/** Sent by the client for a question about the source; the backend resolves it. */
export const DECKS_CHAT = "decks-chat";

/** Sent by the client to grade typed exam answers by meaning; the backend resolves it. */
export const DECKS_GRADE = "decks-grade";

/** Sent by the client to embed a source's parts or a question for chat; the backend resolves it. */
export const DECKS_EMBED = "decks-embed";

/** Sent by the client to map cards to source concepts; the backend resolves it. */
export const DECKS_CONCEPT_MAP = "decks-concept-map";

/** Sent by the client to check card pairs for the same fact; the backend resolves it. */
export const DECKS_OVERLAP = "decks-overlap";

/** Critique sentinel for a tier. Both resolve to one slot; the pair is kept so
 *  the tier can be split later without an older client falling through. */
export function critiqueSentinelForTier(tier: string): string {
  return tier === DECKS_TIER_QUALITY
    ? DECKS_CRITIQUE_QUALITY
    : DECKS_CRITIQUE_FAST;
}
