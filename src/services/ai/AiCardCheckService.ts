import type { ILogger } from "../../database/DatabaseService.interface";
import type { HttpClient } from "./HttpClient";
import { parseCardCheck, type CardFinding, type CheckBatch } from "./card-check";
import { DECKS_CARD_CHECK } from "./models";
import { createProvider } from "./providers";
import { completeKept } from "./providers/complete-kept";
import type { AiProviderConfig } from "./types";

/** Batches in flight at once. */
const CONCURRENCY = 3;

export interface CardCheckResult {
  findings: CardFinding[];
  /** Cards that were compared; a batch that failed leaves its cards out. */
  checked: string[];
}

/** Compares finished cards with the pages they came from. The hosted provider only. */
export class AiCardCheckService {
  constructor(
    private readonly http: HttpClient,
    private readonly logger?: ILogger,
  ) {}

  static supports(config: AiProviderConfig): boolean {
    return config.provider === "decks-pro";
  }

  async check(config: AiProviderConfig, batches: readonly CheckBatch[], signal?: AbortSignal): Promise<CardCheckResult> {
    const out: CardCheckResult = { findings: [], checked: [] };
    if (!AiCardCheckService.supports(config) || !config.apiKey) return out;
    const provider = createProvider({ ...config, model: DECKS_CARD_CHECK }, this.http);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < batches.length && !signal?.aborted) {
        const batch = batches[next++];
        const { cards, source } = batch;
        try {
          const reply = await completeKept(provider, {
            system: "",
            user: "",
            rawCardCheck: {
              source,
              cards: cards.map(({ card }) => ({ front: card.front, back: card.back, notes: card.notes, ...(card.page ? { page: card.page } : {}) })),
            },
            json: false,
            signal,
          });
          out.findings.push(...parseCardCheck(reply, batch));
          out.checked.push(...cards.map((c) => c.id));
        } catch (e) {
          this.logger?.debug(`Card check failed for ${cards.length} cards: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
    return out;
  }
}
