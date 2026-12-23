import type { ILogger } from "../../database/DatabaseService.interface";
import type { ExamJudgeItem } from "../ExamAttempt";
import type { ExamJudgement } from "../ExamJudging";
import type { HttpClient } from "./HttpClient";
import { createProvider } from "./providers";
import { DECKS_GRADE } from "./models";
import { parseGradeVerdicts } from "./grading";
import type { AiProviderConfig } from "./types";

/** Grades exam answers, typed or pictured, by meaning through the backend. */
export class AiGradingService {
  constructor(
    private readonly http: HttpClient,
    private readonly logger?: ILogger,
  ) {}

  /** Only the hosted provider grades by meaning. */
  static supports(config: AiProviderConfig): boolean {
    return config.provider === "decks-pro";
  }

  /** One request's verdicts by item id; items the backend left out are absent. Throws when the request fails. */
  async grade(
    config: AiProviderConfig,
    items: ExamJudgeItem[],
    signal?: AbortSignal,
  ): Promise<Map<string, ExamJudgement>> {
    if (items.length === 0 || !AiGradingService.supports(config)) return new Map();
    const provider = createProvider({ ...config, model: DECKS_GRADE }, this.http);
    const asked = new Set(items.map((i) => i.id));
    this.logger?.debug(`AI grading of ${items.length} answers`);
    const raw = await provider.complete({ system: "", user: "", rawGrade: items, json: false, signal });
    return new Map([...parseGradeVerdicts(raw)].filter(([id]) => asked.has(id)));
  }
}
