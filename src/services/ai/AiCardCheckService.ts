import type { ILogger } from "../../database/DatabaseService.interface";
import { checkBatchesFor, withExcerpt, type CheckBatch, type CheckSource, type CheckedCard } from "./card-check";
import { isRubricCode, type CardVerdict } from "./critique-prompt";
import type { GeneratedCard, GenerationForm } from "./generation-prompt";
import type { HttpClient } from "./HttpClient";
import { DECKS_CARD_REVIEW } from "./models";
import { createProvider } from "./providers";
import type { AiProvider } from "./providers/AiProvider";
import { completeKept } from "./providers/complete-kept";
import type { AiProviderConfig } from "./types";

/** Batches in flight at once. */
const CONCURRENCY = 3;

/** Finished cards, and what they were made from; without it only the cards themselves are judged. */
export interface CardCheckJob {
  cards: readonly CheckedCard[];
  source: CheckSource | null;
}

/** What came back about a card: its corrected text, and what is still in doubt. */
export interface CardOutcome {
  id: string;
  card?: GeneratedCard;
  verdict?: CardVerdict;
}

/** One line of a reply, which names cards by their number in the request. */
interface ReviewLine {
  done?: number[];
  n?: number;
  codes?: string[];
  fix?: string;
  card?: Pick<GeneratedCard, "front" | "back" | "notes">;
}

function readLine(line: string): ReviewLine | null {
  if (!line.trim()) return null;
  try {
    return JSON.parse(line) as ReviewLine;
  } catch {
    return null;
  }
}

function outcomeOf(asked: CheckedCard, { codes, fix = "", card }: ReviewLine, source: string): CardOutcome {
  const known = (codes ?? []).filter(isRubricCode);
  return {
    id: asked.id,
    ...(card ? { card: { ...asked.card, ...card } } : {}),
    ...(known.length > 0 ? { verdict: { id: asked.id, verdict: "flagged", codes: known, fix: withExcerpt(fix, source) } } : {}),
  };
}

/** Has finished cards looked over, and takes back what was corrected or is in doubt. The hosted provider only. */
export class AiCardCheckService {
  constructor(
    private readonly http: HttpClient,
    private readonly logger?: ILogger,
  ) {}

  static supports(config: AiProviderConfig): boolean {
    return config.provider === "decks-pro";
  }

  /** The cards that changed or carry a mark. `onThrough` names cards as soon as nothing more will be said about them. */
  async run(
    config: AiProviderConfig,
    { cards, source }: CardCheckJob,
    { onThrough, signal }: { onThrough?: (ids: string[]) => void; signal?: AbortSignal } = {},
  ): Promise<CardOutcome[]> {
    if (!AiCardCheckService.supports(config) || !config.apiKey) return [];
    const provider = createProvider({ ...config, model: DECKS_CARD_REVIEW }, this.http);
    const forms = [...new Set(cards.map((c) => c.form))];
    const batches = forms.flatMap((form) =>
      checkBatchesFor(cards.filter((c) => c.form === form), source).map((batch) => ({ form, batch })),
    );
    const outcomes = new Map<string, CardOutcome>();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < batches.length && !signal?.aborted) {
        const { form, batch } = batches[next++];
        try {
          await this.ask(provider, form, batch, signal, (line) => {
            const asked = line.n === undefined ? undefined : batch.cards[line.n - 1];
            if (asked) outcomes.set(asked.id, outcomeOf(asked, line, batch.source));
            const through = (line.done ?? []).flatMap((n) => batch.cards[n - 1]?.id ?? []);
            if (through.length > 0) onThrough?.(through);
          });
        } catch (e) {
          this.logger?.debug(`The check of ${batch.cards.length} cards broke off: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
    return [...outcomes.values()];
  }

  /** Sends one batch and hands on each line as it is complete, so a reply that breaks off still counts. */
  private async ask(
    provider: AiProvider,
    form: GenerationForm,
    { cards, source }: CheckBatch,
    signal: AbortSignal | undefined,
    onLine: (line: ReviewLine) => void,
  ): Promise<void> {
    let rest = "";
    const take = (text: string): void => {
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const read = readLine(line);
        if (read) onLine(read);
      }
    };
    const rawCardReview = {
      form,
      source,
      cards: cards.map(({ card }) => ({ front: card.front, back: card.back, notes: card.notes, ...(card.page ? { page: card.page } : {}) })),
    };
    await completeKept(provider, { system: "", user: "", rawCardReview, json: false, signal }, take);
    take("\n");
  }
}
