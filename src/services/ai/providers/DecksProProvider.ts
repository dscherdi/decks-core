import { DECKS_PRO_DEFAULT_BASE_URL } from "../models";
import { AiError } from "../types";
import { OpenAiProvider } from "./OpenAiProvider";
import type { ProviderCompleteRequest, StreamTimeouts } from "./AiProvider";

/**
 * Hosted Decks Pro provider. Wire-compatible with OpenAI chat-completions, but
 * posts to the Decks Pro backend's /api/generate and authenticates with a license
 * key (carried by config.apiKey -> Authorization: Bearer, inherited from the base).
 */
export class DecksProProvider extends OpenAiProvider {
  protected endpoint(): string {
    const base = (this.config.baseUrl?.trim() || DECKS_PRO_DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (!base) {
      throw new AiError("provider_error", "No Decks Pro server URL configured");
    }
    return `${base}/api/generate`;
  }

  // The backend answers in plain text.
  protected useJsonResponseFormat(): boolean {
    return false;
  }

  // Requests carry the materials, not finished messages.
  buildsPromptServerSide(): boolean {
    return true;
  }

  // A second, non-streamed attempt would run the whole generation again.
  allowsNonStreamingFallback(): boolean {
    return false;
  }

  // The backend opens the stream and keeps it alive while the model works.
  streamTimeouts(): StreamTimeouts {
    return { firstByteMs: 45_000, idleMs: 60_000 };
  }

  protected buildBody(req: ProviderCompleteRequest): Record<string, unknown> {
    // OCR: send only the image(s). A prefix, so an older saved name still matches.
    if (this.config.model.startsWith("decks-ocr")) {
      return {
        model: this.config.model,
        images: req.images?.map((im) => ({
          mimeType: im.mimeType,
          dataBase64: im.dataBase64,
        })),
      };
    }
    // Occlusion: the image and the options.
    if (req.rawOcclusion) {
      return {
        model: this.config.model,
        images: req.images?.map((im) => ({ mimeType: im.mimeType, dataBase64: im.dataBase64 })),
        occlusion: req.rawOcclusion,
      };
    }
    if (req.rawConceptSource !== undefined) {
      return { model: this.config.model, concepts: { source: req.rawConceptSource } };
    }
    if (req.rawDocumentMap !== undefined) {
      return { model: this.config.model, documentMap: { source: req.rawDocumentMap } };
    }
    if (req.rawCardReview) {
      return { model: this.config.model, cardReview: req.rawCardReview };
    }
    // Exam answers, typed or pictured.
    if (req.rawGrade) {
      return { model: this.config.model, grade: { items: req.rawGrade } };
    }
    // One vector comes back per text.
    if (req.rawEmbed) {
      return { model: this.config.model, embed: req.rawEmbed };
    }
    if (req.rawConceptMap) {
      return { model: this.config.model, conceptMap: req.rawConceptMap };
    }
    if (req.rawOverlap) {
      return { model: this.config.model, overlap: { pairs: req.rawOverlap } };
    }
    // A question and its grounding.
    if (req.rawChat) {
      return {
        model: this.config.model,
        chat: req.rawChat,
        images: req.images?.map((im) => ({ mimeType: im.mimeType, dataBase64: im.dataBase64 })),
      };
    }
    if (req.rawRefactor) {
      const r = req.rawRefactor;
      return {
        model: this.config.model,
        refactor: {
          current: r.current,
          instructions: r.instructions,
          targetKeys: r.targetKeys,
          sourceContext: r.sourceContext,
          split: !!r.split,
        },
        images: req.images?.map((im) => ({
          mimeType: im.mimeType,
          dataBase64: im.dataBase64,
        })),
      };
    }
    // Generation: the materials.
    if (req.rawSource !== undefined || req.rawPrompt !== undefined) {
      return {
        model: this.config.model,
        source: req.rawSource ?? "",
        prompt: req.rawPrompt ?? "",
        context: req.rawContext,
        generatedSoFar: req.rawGeneratedSoFar,
        refining: req.rawRefining,
        images: req.images?.map((im) => ({
          mimeType: im.mimeType,
          dataBase64: im.dataBase64,
        })),
        cardType: req.rawCardType,
        format: "markdown",
      };
    }
    return super.buildBody(req);
  }
}
