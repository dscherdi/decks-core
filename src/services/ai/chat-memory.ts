import type { ChatTurn, TurnRanker } from "./chat";
import type { ReadingUnit } from "./chat-reading";
import type { IndexedSource, ReadingIndex } from "./ReadingIndex";
import { textKey, vectorCosine, type ReadingVectors } from "./reading-vectors";
import type { AiProviderConfig } from "./types";

/** The vectors file of a notebook's chat. */
export function chatVectorsId(sessionId: string): string {
  return `c${textKey(sessionId)}`;
}

function turnUnits(turns: readonly ChatTurn[]): ReadingUnit[] {
  return turns.map((t, i) => ({ sourceKey: "chat", sourceTitle: "", n: i, pdf: false, text: `${t.question}\n${t.answer}` }));
}

/** The chat as a source to index; the file keeps only the exchanges still in the thread. */
export function chatSource(sessionId: string, turns: readonly ChatTurn[]): IndexedSource {
  return { id: chatVectorsId(sessionId), units: turnUnits(turns), keepOthers: false };
}

/** Embed the exchanges that have no vector yet. */
export function indexChatTurns(
  index: ReadingIndex,
  config: AiProviderConfig,
  sessionId: string,
  turns: readonly ChatTurn[],
  signal?: AbortSignal,
): Promise<ReadingVectors | null> {
  return index.index(config, chatSource(sessionId, turns), signal);
}

/** Older exchanges ranked by meaning; throws when nothing is embedded, so the caller ranks by keywords. */
export function embeddingTurnRanker(index: ReadingIndex, config: AiProviderConfig, sessionId: string): TurnRanker {
  return async (question, turns) => {
    const stored = await index.stored([chatVectorsId(sessionId)]);
    if (!stored) throw new Error("no chat vectors");
    const query = await index.query(config, question);
    if (!query || query.space !== stored.space) throw new Error("no question vector");
    const scored = turnUnits(turns).flatMap((unit, i) => {
      const vector = stored.units.get(textKey(unit.text));
      return vector && vector.length === query.vector.length ? [{ i, score: vectorCosine(query.vector, vector) }] : [];
    });
    if (scored.length === 0) throw new Error("no chat vectors");
    return scored.sort((a, b) => b.score - a.score).map((s) => s.i);
  };
}
