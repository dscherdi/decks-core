import type { ExamAttempt, ExamJudgeItem, ExamJudgeRemarks } from "./ExamAttempt";
import { mapWithConcurrency } from "../utils/concurrency";

export type ExamJudgeVerdict = "correct" | "incorrect" | "unsure";

export interface ExamJudgement extends ExamJudgeRemarks {
  verdict: ExamJudgeVerdict;
}

/** Judges one request's answers by id; throws when the check could not run at all. */
export type ExamJudge = (
  items: ExamJudgeItem[],
  signal?: AbortSignal
) => Promise<Map<string, ExamJudgement>>;

export interface JudgeOutcome {
  /** Question indices the student must now grade themselves. */
  unresolved: number[];
  /** True when the judge was unavailable or a request failed. */
  failed: boolean;
}

/** Typed answers in one request, few enough that the first verdicts come back early. */
export const TYPED_PER_REQUEST = 20;
const REQUESTS_AT_ONCE = 4;

const ONE_TYPED_MS = 10_000;
const TYPED_ROUND_MS = 15_000;
const PICTURES_MS = 30_000;
const MORE_PICTURES_MS = 10_000;

/** A picture travels alone, so a slow one holds nothing else back. */
function requestsFor(items: ExamJudgeItem[]): ExamJudgeItem[][] {
  const typed = items.filter((item) => !item.image);
  const requests: ExamJudgeItem[][] = [];
  for (let i = 0; i < typed.length; i += TYPED_PER_REQUEST) requests.push(typed.slice(i, i + TYPED_PER_REQUEST));
  return [...requests, ...items.filter((item) => item.image).map((item) => [item])];
}

/** How long to wait for these answers before the student grades what is left. */
export function judgeTimeoutMs(items: readonly ExamJudgeItem[]): number {
  const pictures = items.filter((item) => item.image).length;
  if (pictures === 0) return items.length <= 1 ? ONE_TYPED_MS : TYPED_ROUND_MS;
  return PICTURES_MS + MORE_PICTURES_MS * (Math.ceil(pictures / REQUESTS_AT_ONCE) - 1);
}

/**
 * Judge the pending answers, applying verdicts as they arrive and none once `signal` aborts.
 * What stays open, all of it when there is no judge, is returned for self-grading.
 */
export async function judgePending(
  attempt: ExamAttempt,
  judge: ExamJudge | null,
  indices?: readonly number[],
  signal?: AbortSignal
): Promise<JudgeOutcome> {
  const items = attempt.pendingJudgements(indices);
  let failed = judge === null && items.length > 0;
  if (judge) {
    await mapWithConcurrency(requestsFor(items), REQUESTS_AT_ONCE, async (request) => {
      if (signal?.aborted) return;
      try {
        const judgements = await judge(request, signal);
        if (signal?.aborted) return;
        for (const item of request) {
          const judged = judgements.get(item.id);
          if (!judged) continue;
          const { verdict, ...remarks } = judged;
          attempt.applyJudgement(
            Number(item.id),
            item.image?.dataBase64 ?? item.given,
            verdict === "unsure" ? null : verdict === "correct",
            remarks
          );
        }
      } catch {
        failed = true;
      }
    });
  }
  const scope = indices ?? attempt.questions.map((_q, i) => i);
  return { unresolved: scope.filter((i) => attempt.needsSelfVerdict(i)), failed };
}
