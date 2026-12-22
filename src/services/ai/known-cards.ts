import { readingTerms } from "./chat-reading";
import type { GeneratedCard } from "./generation-prompt";

/** The cards that share the most words with a text, at most `limit`, in the order given. All of them while they fit. */
export function relatedCards(cards: readonly GeneratedCard[], text: string, limit: number): GeneratedCard[] {
  if (cards.length <= limit) return [...cards];
  const words = new Set(readingTerms(text));
  return cards
    .map((card, i) => {
      const terms = [...new Set(readingTerms(`${card.front} ${card.back}`))];
      const shared = terms.filter((t) => words.has(t)).length;
      return { card, i, score: shared / Math.sqrt(terms.length || 1) };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .sort((a, b) => a.i - b.i)
    .map((r) => r.card);
}
