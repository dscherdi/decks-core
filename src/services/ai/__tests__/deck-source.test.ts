import type { Flashcard } from "../../../database/types";
import { I18n } from "../../../i18n/I18n";
import type { LanguageCode } from "../../../i18n/locales";
import { DEFAULT_SETTINGS } from "../../../settings";
import { buildScopeTree, type ScopeNode } from "../../../utils/stats-scope";
import { CHAT_SOURCE_CHARS, mapReading } from "../chat-reading";
import { sourceHasCards } from "../chat";
import {
  askedDecks,
  cardDueLabel,
  cardListLine,
  cardStudyLine,
  citedCards,
  citedNumber,
  deckChatSource,
  deckReadingUnits,
  deckReadLine,
  deckSourceCards,
  fromCardsLabel,
  missedMost,
  questionAboutCards,
  readCardsLabel,
  readDeckSource,
  renumberCards,
  unitsOfCards,
  withoutCardCitations,
} from "../deck-source";

let made = 0;
function card(patch: Partial<Flashcard> = {}): Flashcard {
  made += 1;
  return {
    id: `card_${made}`,
    deckId: "bio",
    front: `Front ${made}`,
    back: `Back ${made}`,
    type: "header-paragraph",
    sourceFile: "Bio.md",
    contentHash: "",
    breadcrumb: "Transport",
    notes: "",
    tags: [],
    hint: "",
    clozeText: null,
    clozeOrder: null,
    state: "new",
    dueDate: "2026-12-01T00:00:00.000Z",
    interval: 0,
    repetitions: 0,
    difficulty: 0,
    stability: 0,
    lapses: 0,
    lastReviewed: null,
    suspendedAt: null,
    buriedUntil: null,
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

const speak = (language: LanguageCode) => I18n.init({ ...DEFAULT_SETTINGS, i18n: { language } });
const names = new Map([["bio", "Cell biology"], ["chem", "Chemistry"]]);
const cardsOf = (rows: Flashcard[], limit?: number) => deckSourceCards(rows, names, limit);
const key = (k: string) => ({ key: k });

beforeEach(() => {
  made = 0;
  speak("en");
});

describe("deckSourceCards", () => {
  it("numbers the cards in order and keeps what each one asks and answers", () => {
    const { cards, more } = cardsOf([card({ notes: "See p. 4" }), card()]);
    expect(more).toBe(false);
    expect(cards.map((c) => c.n)).toEqual([1, 2]);
    expect(cards[0]).toMatchObject({ id: "card_1", deck: "Cell biology", heading: "Transport", picture: false, due: null });
    expect(cards[0].text).toBe("Front 1\nAnswer: Back 1\nNote: See p. 4");
  });

  it("counts cloze siblings once, without their marks", () => {
    const back = "==Water== crosses a ==membrane==";
    const { cards } = cardsOf([
      card({ type: "cloze", front: "Osmosis", back, clozeText: "Water", clozeOrder: 0, lapses: 2, state: "review", dueDate: "2026-12-30T00:00:00.000Z" }),
      card({ type: "cloze", front: "Osmosis", back, clozeText: "membrane", clozeOrder: 1, lapses: 1, state: "review", dueDate: "2026-12-24T00:00:00.000Z" }),
      card(),
    ]);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ n: 1, ids: ["card_1", "card_2"], missed: 3, due: "2026-12-24T00:00:00.000Z" });
    expect(cards[0].text).toBe("Osmosis\nAnswer: Water crosses a membrane");
  });

  it("keeps comparisons in a code block when it drops a cloze's marks", () => {
    const code = "```python\nif a == b and b == c:\n    pass\n```";
    const { cards } = cardsOf([
      card({ type: "cloze", front: "Branch", back: `${code}\nIt is ==true==.`, clozeText: "true", clozeOrder: 0 }),
    ]);
    expect(cards[0].text).toBe(`Branch\nAnswer: ${code}\nIt is true.`);
  });

  it("counts a reverse card with the card it reads backwards", () => {
    const { cards } = cardsOf([card({ front: "le chat", back: "cat" }), card({ id: "rcard_1", front: "cat", back: "le chat", lapses: 2 })]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ front: "le chat", ids: ["card_1", "rcard_1"], missed: 2 });
  });

  it("reads a labelled picture by its labels, and marks a card that is only a picture", () => {
    const picture = "![[cell.png|400]]";
    const { cards } = cardsOf([
      card({ type: "image-occlusion", front: picture, back: "1. Nucleus\n2. Golgi", clozeText: "Nucleus", clozeOrder: 0 }),
      card({ type: "image-occlusion", front: picture, back: "1. Nucleus\n2. Golgi", clozeText: "Golgi", clozeOrder: 1 }),
      card({ front: "Which organelle?", back: "![[golgi.jpg]]" }),
      card({ front: "A picture ![x](a.png) and words", back: "Yes" }),
    ]);
    expect(cards.map((c) => c.picture)).toEqual([false, true, false]);
    expect(cards[0].text).toBe("(picture)\nLabels in the picture: Nucleus, Golgi");
    expect(cards[1].text).toBe("Which organelle?\nAnswer: (picture)");
    expect(cards[2].text).toBe("A picture (picture) and words\nAnswer: Yes");
  });

  it("stops at the limit and says there are more", () => {
    const rows = Array.from({ length: 5 }, () => card());
    expect(cardsOf(rows, 3)).toMatchObject({ more: true, cards: [{ n: 1 }, { n: 2 }, { n: 3 }] });
    expect(cardsOf(rows, 5).more).toBe(false);
    expect(deckReadLine(cardsOf(rows, 3))).toBe("Deck · only the first 3 are read");
    expect(deckReadLine(cardsOf(rows, 5))).toBe("Deck · 5 cards · always up to date");
  });

  it("leaves comments out", () => {
    expect(cardsOf([card({ back: "Yes %%private%%" })]).cards[0].text).toBe("Front 1\nAnswer: Yes");
  });
});

describe("missedMost", () => {
  it("names the cards missed most, most missed first, and none when nothing was missed", () => {
    const { cards } = cardsOf([0, 3, 1, 6, 2, 1, 4].map((lapses) => card({ lapses })));
    expect(missedMost(cards).map((c) => [c.n, c.missed])).toEqual([[4, 6], [7, 4], [2, 3], [5, 2], [3, 1]]);
    expect(missedMost(cardsOf([card()]).cards)).toEqual([]);
  });
});

describe("what chat reads", () => {
  const two = () => {
    const bio = cardsOf([card(), card({ lapses: 4 }), card({ breadcrumb: "Inside the cell" })]).cards;
    const chem = cardsOf([card({ deckId: "chem", breadcrumb: "" }), card({ deckId: "chem", breadcrumb: "" })]).cards;
    return askedDecks([
      { source: key("deck:bio"), name: "Cell biology", cards: bio },
      { source: key("deck:chem"), name: "Chemistry", cards: chem },
    ]);
  };

  it("numbers cards on across decks, and keeps how often one was missed to itself", () => {
    const [bio, chem] = two();
    const text = deckChatSource(bio);
    expect(text).toContain("### Transport\n");
    expect(text).toContain("[card 2] Front 2\nAnswer: Back 2\n");
    expect(text).not.toMatch(/missed|review/i);
    expect(text).toContain("Inside the cell\n[card 3] Front 3");
    expect(deckChatSource(chem)).toContain("[card 4] Front 4");
    expect(sourceHasCards(text)).toBe(true);
    expect(sourceHasCards("A note about [card 3] games")).toBe(false);
  });

  it("names the deck in the heading when a source holds several", () => {
    const { cards } = cardsOf([card(), card({ deckId: "chem", breadcrumb: "Acids" })]);
    const [deck] = askedDecks([{ source: key("folder:Uni"), name: "Uni", cards }]);
    const text = deckChatSource(deck);
    expect(text).toContain("### Cell biology › Transport");
    expect(text).toContain("Chemistry › Acids\n[card 2]");
  });

  it("sends a long deck as a map with the cards a question names in full", () => {
    const rows = Array.from({ length: 1_500 }, (_, i) =>
      card({ front: `Question ${i + 1} about topic ${i % 40}`, back: `Answer ${"word ".repeat(12)}${i + 1}`, breadcrumb: `Chapter ${Math.floor(i / 100) + 1}` }),
    );
    const decks = askedDecks([{ source: key("deck:bio"), name: "Cell biology", cards: cardsOf(rows).cards }]);
    const units = deckReadingUnits(decks[0]);
    expect(units.every((u) => (u.cards?.last ?? 0) >= (u.cards?.first ?? 1))).toBe(true);
    expect(units[units.length - 1].cards?.last).toBe(1_500);
    const asked = unitsOfCards(units, decks, ["card_1400"]);
    expect(asked).toHaveLength(1);
    const reading = mapReading("Explain this", units, { asked });
    expect(reading.source.length).toBeLessThan(CHAT_SOURCE_CHARS + 500);
    expect(reading.source).toContain("[card 1400] Question 1400");
    expect(reading.source).toMatch(/\[cards \d+–\d+\] · Chapter 1/);
    expect(reading.read.sections).toEqual([]);
    expect(reading.read.cards?.some(([first, last]) => first <= 1_400 && last >= 1_400)).toBe(true);
  });

  it("lists every card's question for a question about the whole deck, and spans of cards once they no longer fit", () => {
    const deckOf = (count: number) =>
      askedDecks([{ source: key("deck:long"), name: "Long", cards: cardsOf(Array.from({ length: count }, () => card())).cards }])[0];
    const all = mapReading("How do these fit together?", deckReadingUnits(deckOf(300)), { whole: true });
    expect(all.source).toContain("[card 1] Front 1\n[card 2] Front 2");
    expect(all.source).toContain("[card 300] Front 300");
    const spans = mapReading("How do these fit together?", deckReadingUnits(deckOf(300)), { whole: true, budget: 4_000 });
    expect(spans.source.length).toBeLessThan(4_500);
    expect(sourceHasCards(spans.source)).toBe(true);
  });

  it("keeps the text a part is ranked by free of numbers, so a new card does not change the others", () => {
    const [bio] = two();
    expect(deckReadingUnits(bio)[0].text).not.toContain("[card");
  });
});

describe("citations", () => {
  const decks = () =>
    askedDecks([
      { source: key("deck:bio"), name: "Cell biology", cards: cardsOf([card(), card(), card()]).cards },
      { source: key("deck:chem"), name: "Chemistry", cards: cardsOf([card({ deckId: "chem" })]).cards },
    ]);

  it("resolves cited numbers to cards and drops numbers no card has", () => {
    const cited = citedCards([4, 2, 99, 2], decks());
    expect(cited).toEqual([
      { n: 4, id: "card_4", key: "deck:chem", at: 1 },
      { n: 2, id: "card_2", key: "deck:bio" },
    ]);
    expect(cited.map(citedNumber)).toEqual([1, 2]);
  });

  it("adds the numbers a question is about", () => {
    expect(questionAboutCards("Explain these", ["card_4", "card_1", "gone"], decks())).toBe("Explain these [card 4, card 1]");
    expect(questionAboutCards("Explain these", ["gone"], decks())).toBe("Explain these");
  });

  it("puts an earlier answer's cards under their numbers now", () => {
    const before = citedCards([2, 3], decks());
    const [bio] = decks();
    const now = askedDecks([{ source: key("deck:bio"), name: "Cell biology", cards: [bio.cards[0], { ...bio.cards[1], n: 2, id: "new", ids: ["new"] }, { ...bio.cards[2], id: "card_2", ids: ["card_2"] }] }]);
    expect(renumberCards("Water moves [card 2]. It bursts [card 3], as on [p. 4].", before, now)).toBe(
      "Water moves [card 3]. It bursts, as on [p. 4].",
    );
  });
});

describe("an answer kept as a card", () => {
  it("loses its card citations and keeps its pages and its layout", () => {
    expect(withoutCardCitations("Water moves in [card 3], and the cell bursts [card 4]. See [p. 4].")).toBe(
      "Water moves in, and the cell bursts. See [p. 4].",
    );
    expect(withoutCardCitations("1. **[card 6] Sodium pump** costs ATP ([card 6])\n2. **Osmosis** [card 3] does not, f() too")).toBe(
      "1. **Sodium pump** costs ATP\n2. **Osmosis** does not, f() too",
    );
  });
});

describe("labels", () => {
  it("names the cards an answer came from, or counts them when there are many", () => {
    const cited = (ns: number[]) => ns.map((n) => ({ n, id: `c${n}`, key: "deck:bio" }));
    expect(fromCardsLabel(cited([35, 31, 34]))).toBe("From cards 31, 34, and 35");
    expect(fromCardsLabel(cited([31]))).toBe("From card 31");
    expect(fromCardsLabel(cited([1, 2, 3, 4, 5, 6, 7]))).toBe("From 7 cards");
    expect(readCardsLabel([[1, 24], [31, 38]])).toBe("cards 1–24, 31–38");
  });

  it("says when a card is due and how often it was missed", () => {
    const now = new Date(2026, 11, 22, 20);
    const at = (days: number) => new Date(2026, 11, 22 + days, 4).toISOString();
    expect(cardDueLabel(at(1), now)).toBe("due tomorrow");
    expect(cardDueLabel(at(-9), now)).toBe("due today");
    expect(cardDueLabel(at(3), now)).toBe("due in 3 days");
    expect(cardDueLabel(at(90), now)).toBe("due in 3 months");
    expect(cardStudyLine({ missed: 4, due: at(1) }, now)).toBe("Missed 4 times · due tomorrow");
    expect(cardStudyLine({ missed: 0, due: null }, now)).toBe("New");
    expect(cardListLine({ heading: "Cells › Transport", deck: "Bio", missed: 1 }, false)).toBe("Transport · missed once");
    expect(cardListLine({ heading: "", deck: "Bio", missed: 0 }, true)).toBe("Bio");
    expect(cardListLine({ heading: "", deck: "Bio", missed: 2 }, false)).toBe("Missed 2 times");
  });

  it("fills in every language", () => {
    for (const code of ["ar", "de", "ru", "ja", "zh", "zh-TW", "sq"] as const) {
      speak(code);
      expect(fromCardsLabel([{ n: 3, id: "a", key: "k" }, { n: 5, id: "b", key: "k" }])).toMatch(/3.*5|٣.*٥/);
      expect(cardStudyLine({ missed: 2, due: null })).not.toMatch(/[{}]/);
    }
  });
});

describe("readDeckSource", () => {
  const deck = (id: string, filepath: string) => ({ id, name: id, filepath, tag: "#flashcards", fileTags: ["#flashcards"] });
  const tree = (): ScopeNode =>
    buildScopeTree({
      decks: [deck("bio", "Uni/bio.md"), deck("chem", "Uni/chem.md")],
      cardCounts: new Map(),
      tagScope: { baseTag: "#flashcards" } as never,
      customDecks: [{ id: "exam", name: "Exam week", cards: 0 }],
    });
  const db = (rows: Record<string, Flashcard[]>, positions: Record<string, number> = {}) => ({
    getFlashcardsByDeck: jest.fn(async (id: string) => rows[id] ?? []),
    getFlashcardsForCustomDeck: jest.fn(async (id: string) => rows[id] ?? []),
    querySql: jest.fn(async () => Object.entries(positions).map(([id, note_position]) => ({ id, note_position }))),
  });

  it("reads a deck in the order of its note", async () => {
    const rows = [card(), card(), card()];
    const source = await readDeckSource(db({ bio: rows }, { card_1: 2, card_2: 0, card_3: 1 }) as never, tree(), "deck:bio");
    expect(source?.name).toBe("bio");
    expect(source?.cards.map((c) => c.id)).toEqual(["card_2", "card_3", "card_1"]);
  });

  it("reads every deck of a folder, and a custom deck's cards", async () => {
    const store = db({ bio: [card()], chem: [card({ deckId: "chem" })], exam: [card({ deckId: "chem" })] });
    expect((await readDeckSource(store as never, tree(), "folder:Uni"))?.cards.map((c) => c.deck)).toEqual(["bio", "chem"]);
    const custom = await readDeckSource(store as never, tree(), "custom:exam");
    expect(custom).toMatchObject({ name: "Exam week", cards: [{ n: 1, deck: "chem" }] });
  });

  it("says there are more when decks were left out, however few cards the rows make", async () => {
    const clozes = Array.from({ length: 9 }, (_, i) =>
      card({ type: "cloze", front: "Capitals", back: "==a== ==b==", clozeText: `c${i}`, clozeOrder: i }));
    const store = db({ bio: clozes, chem: [card({ deckId: "chem" })] });
    const read = await readDeckSource(store as never, tree(), "folder:Uni", 2);
    expect(read).toMatchObject({ more: true, cards: [{ front: "Capitals" }] });
    expect(store.getFlashcardsByDeck).toHaveBeenCalledTimes(1);
    expect((await readDeckSource(store as never, tree(), "folder:Uni"))?.more).toBe(false);
  });

  it("is null once the deck is gone", async () => {
    expect(await readDeckSource(db({}) as never, tree(), "deck:gone")).toBeNull();
  });
});
