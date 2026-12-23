import type { ILogger } from "../../database/DatabaseService.interface";
import type { HttpClient } from "./HttpClient";
import { parseCardCheck, type CardFinding, type CheckBatch, type CheckedCard } from "./card-check";
import { DECKS_CARD_CHECK, DECKS_QUALITY_CHECK } from "./models";
import { createProvider } from "./providers";
import type { AiProvider, ProviderCompleteRequest } from "./providers/AiProvider";
import { completeKept } from "./providers/complete-kept";
import { parseQualityCheck, type QualityFinding } from "./quality-check";
import type { AiProviderConfig } from "./types";

/** Batches in flight at once. */
const CONCURRENCY = 3;
/** Cards judged in one request, as many as the check was measured with. */
const QUALITY_BATCH_CARDS = 24;

export interface CardCheckResult {
  findings: CardFinding[];
  /** Cards that were compared; a batch that failed leaves its cards out. */
  checked: string[];
}

const textOf = ({ card }: CheckedCard): { front: string; back: string; notes: string } => ({
  front: card.front,
  back: card.back,
  notes: card.notes,
});

/** Checks finished cards: their facts against the pages they came from, and their wording and worth. The hosted provider only. */
export class AiCardCheckService {
  constructor(
    private readonly http: HttpClient,
    private readonly logger?: ILogger,
  ) {}

  static supports(config: AiProviderConfig): boolean {
    return config.provider === "decks-pro";
  }

  /** Compares cards with their pages. */
  async check(config: AiProviderConfig, batches: readonly CheckBatch[], signal?: AbortSignal): Promise<CardCheckResult> {
    const out: CardCheckResult = { findings: [], checked: [] };
    await this.each({ ...config, model: DECKS_CARD_CHECK }, batches, signal, async (batch, ask) => {
      const cards = batch.cards.map((c) => ({ ...textOf(c), ...(c.card.page ? { page: c.card.page } : {}) }));
      const reply = await ask({ rawCardCheck: { source: batch.source, cards } });
      out.findings.push(...parseCardCheck(reply, batch));
      out.checked.push(...batch.cards.map((c) => c.id));
    });
    return out;
  }

  /** Judges wording and worth, from the cards alone. */
  async judge(config: AiProviderConfig, cards: readonly CheckedCard[], signal?: AbortSignal): Promise<QualityFinding[]> {
    const out: QualityFinding[] = [];
    const batches: Array<{ cards: CheckedCard[] }> = [];
    for (let i = 0; i < cards.length; i += QUALITY_BATCH_CARDS) batches.push({ cards: cards.slice(i, i + QUALITY_BATCH_CARDS) });
    await this.each({ ...config, model: DECKS_QUALITY_CHECK }, batches, signal, async (batch, ask) => {
      out.push(...parseQualityCheck(await ask({ rawQualityCheck: { cards: batch.cards.map(textOf) } }), batch.cards));
    });
    return out;
  }

  /** Runs every batch, a few at a time; one that fails is logged and left out. */
  private async each<B extends { cards: readonly CheckedCard[] }>(
    config: AiProviderConfig,
    batches: readonly B[],
    signal: AbortSignal | undefined,
    run: (batch: B, ask: (raw: Pick<ProviderCompleteRequest, "rawCardCheck" | "rawQualityCheck">) => Promise<string>) => Promise<void>,
  ): Promise<void> {
    if (!AiCardCheckService.supports(config) || !config.apiKey) return;
    const provider: AiProvider = createProvider(config, this.http);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < batches.length && !signal?.aborted) {
        const batch = batches[next++];
        try {
          await run(batch, (raw) => completeKept(provider, { system: "", user: "", ...raw, json: false, signal }));
        } catch (e) {
          this.logger?.debug(`${config.model} failed for ${batch.cards.length} cards: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
  }
}
