import type { ILogger } from "../../database/DatabaseService.interface";
import type { HttpClient } from "./HttpClient";
import { createProvider } from "./providers";
import {
  buildChatMessages,
  parseChatAnswer,
  chatHistoryChars,
  selectChatHistory,
  type AnswerSource,
  type ChatAnswer,
  type ChatRequest,
  deckForChat,
  CHAT_MAX_IMAGES,
  sourceHasCards,
} from "./chat";
import type { AiProviderConfig } from "./types";
import { AiError } from "./types";

export interface ChatResult {
  answer: ChatAnswer;
  debug?: { provider: string; model: string; system: string; user: string; raw: string };
}

function answerSource(req: ChatRequest): AnswerSource {
  if (!sourceHasCards(req.source)) return "pages";
  return /^\[(?:p\. \d|§)/m.test(req.source) || req.images?.length ? "mixed" : "cards";
}

/** One question against the attached source. The answer is grounded in what the
 *  caller sends — the source, the cards already made and the known gaps. */
export class AiChatService {
  constructor(
    private readonly http: HttpClient,
    private readonly logger?: ILogger,
  ) {}

  async ask(
    config: AiProviderConfig,
    req: ChatRequest,
    signal?: AbortSignal,
  ): Promise<ChatResult> {
    if (!req.question.trim()) {
      return { answer: { text: "", pages: [], gaps: [] } };
    }
    if (config.provider !== "openai-compatible" && !config.apiKey) {
      throw new AiError("missing_key", "No API key configured for this provider");
    }

    const provider = createProvider(config, this.http);
    const serverSide = provider.buildsPromptServerSide?.() === true;
    const picked = await selectChatHistory(
      req.history ?? [],
      req.question,
      chatHistoryChars(config.provider),
      req.rankTurns,
    );
    const { system, user } = serverSide
      ? { system: "", user: "" }
      : buildChatMessages({ ...req, history: picked.recent, recalled: picked.recalled, earlier: picked.earlier });

    this.logger?.debug("AI chat question");

    const images = req.images?.length ? req.images.slice(0, CHAT_MAX_IMAGES) : undefined;
    const raw = await provider.complete({
      system,
      user,
      images,
      rawChat: serverSide
        ? {
            question: req.question,
            source: req.source,
            staged: [...(req.staged ?? [])],
            uncovered: [...(req.uncovered ?? [])],
            deck: deckForChat(req.deck ?? []),
            history: picked.recent,
            ...(picked.recalled.length ? { recalled: picked.recalled } : {}),
            ...(picked.earlier.length ? { earlier: picked.earlier } : {}),
            ...(req.answers ? { answers: req.answers } : {}),
          }
        : undefined,
      json: false,
      signal,
    });

    return {
      answer: parseChatAnswer(raw, answerSource(req)),
      debug: req.debug
        ? { provider: config.provider, model: config.model, system, user, raw }
        : undefined,
    };
  }
}
