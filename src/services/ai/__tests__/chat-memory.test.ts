import type { HttpClient, HttpRequest } from "../HttpClient";
import { ReadingIndex } from "../ReadingIndex";
import { chatVectorsId, embeddingTurnRanker, indexChatTurns } from "../chat-memory";
import { selectChatHistory } from "../chat";
import type { ReadingVectorStore } from "../reading-vectors";
import type { AiProviderConfig } from "../types";

const PRO: AiProviderConfig = { provider: "decks-pro", model: "decks-tier-fast", apiKey: "dk_x" };

class MemoryStore implements ReadingVectorStore {
  files = new Map<string, string>();
  async list(prefix: string) {
    return [...this.files.keys()].filter((n) => n.startsWith(prefix));
  }
  async read(name: string) {
    return this.files.get(name) ?? null;
  }
  async write(name: string, text: string) {
    this.files.set(name, text);
  }
  async remove(name: string) {
    this.files.delete(name);
  }
}

const b64 = (values: number[]): string => Buffer.from(Int8Array.from(values).buffer).toString("base64");
// A stand-in embedding that knows toothed wheels are gears: those texts point one way, the rest the other.
const vectorOf = (text: string) => (/gear|toothed wheel/i.test(text) ? b64([100, 0]) : b64([0, 100]));

function backend() {
  const sent: Array<{ kind: string; texts: string[] }> = [];
  const http = {
    request: async (req: HttpRequest) => {
      const body = JSON.parse(String(req.body)) as { embed: { kind: string; texts: string[] } };
      sent.push(body.embed);
      const content = JSON.stringify({ space: "s1", dim: 2, vectors: body.embed.texts.map(vectorOf) });
      return { status: 200, text: JSON.stringify({ choices: [{ message: { content } }] }), headers: {} };
    },
  } as HttpClient;
  return { http, sent };
}

const turn = (question: string) => ({ question, answer: "a".repeat(1_000) });

describe("chat memory by meaning", () => {
  it("embeds each exchange once and keeps only the ones still in the chat", async () => {
    const { http, sent } = backend();
    const store = new MemoryStore();
    const index = new ReadingIndex(http, store);
    await indexChatTurns(index, PRO, "s-1", [turn("one"), turn("two")]);
    await indexChatTurns(index, PRO, "s-1", [turn("one"), turn("two"), turn("three")]);
    expect(sent.map((s) => s.texts.length)).toEqual([2, 1]);
    await indexChatTurns(index, PRO, "s-1", []);
    const file = JSON.parse([...store.files.values()][0]) as { units: Record<string, string> };
    expect(Object.keys(file.units)).toHaveLength(0);
  });

  it("brings back an older exchange that shares no words with the question", async () => {
    const { http } = backend();
    const index = new ReadingIndex(http, new MemoryStore());
    const history = [turn("Can you give me an analogy with gears?"), ...Array.from({ length: 8 }, (_, i) => turn(`Q${i}`))];
    await indexChatTurns(index, PRO, "s-1", history);
    const picked = await selectChatHistory(history, "that comparison with toothed wheels", 3_100, embeddingTurnRanker(index, PRO, "s-1"));
    expect(picked.recalled[0]?.question).toBe("Can you give me an analogy with gears?");
  });

  it("falls back to keywords when the chat has no vectors yet", async () => {
    const { http } = backend();
    const index = new ReadingIndex(http, new MemoryStore());
    const history = [turn("exam date is 14 February"), ...Array.from({ length: 8 }, (_, i) => turn(`Q${i}`))];
    const picked = await selectChatHistory(history, "when is my exam date", 3_100, embeddingTurnRanker(index, PRO, "s-1"));
    expect(picked.recalled[0]?.question).toBe("exam date is 14 February");
  });

  it("embeds the question once for sources and older exchanges", async () => {
    const { http, sent } = backend();
    const index = new ReadingIndex(http, new MemoryStore());
    await index.query(PRO, "why?");
    await index.query(PRO, "why?");
    expect(sent.filter((s) => s.kind === "query")).toHaveLength(1);
  });

  it("names a chat's vector file apart from any source's", () => {
    expect(chatVectorsId("abc")).toMatch(/^c/);
    expect(chatVectorsId("abc")).not.toBe(chatVectorsId("abd"));
  });
});
