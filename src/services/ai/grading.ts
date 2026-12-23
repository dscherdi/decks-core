import type { ExamJudgement, ExamJudgeVerdict } from "../ExamJudging";

const VERDICTS = new Set<string>(["correct", "incorrect", "unsure"]);

interface GradeReply {
  verdicts?: Array<{ id?: unknown; verdict?: unknown; note?: unknown; read?: unknown }>;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The backend's grading reply: `{"verdicts":[{"id","verdict","note"?,"read"?}]}`. Unknown entries are dropped. */
export function parseGradeVerdicts(raw: string): Map<string, ExamJudgement> {
  const out = new Map<string, ExamJudgement>();
  let parsed: GradeReply;
  try {
    parsed = JSON.parse(raw) as GradeReply;
  } catch {
    return out;
  }
  for (const entry of Array.isArray(parsed?.verdicts) ? parsed.verdicts : []) {
    if (typeof entry?.id !== "string" || typeof entry.verdict !== "string" || !VERDICTS.has(entry.verdict)) continue;
    const note = textOf(entry.note);
    const read = textOf(entry.read);
    out.set(entry.id, {
      verdict: entry.verdict as ExamJudgeVerdict,
      ...(note ? { note } : {}),
      ...(read ? { read } : {}),
    });
  }
  return out;
}
