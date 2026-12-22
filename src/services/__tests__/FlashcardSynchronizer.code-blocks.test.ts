import initSqlJs, { type Database } from "sql.js";
import { CREATE_TABLES_SQL } from "../../database/schemas";
import { DEFAULT_DECK_PROFILE, DEFAULT_PROFILE_ID, type DeckProfile } from "../../database/types";
import { generateClozeFlashcardId, generateContentHash, generateFlashcardId } from "../../utils/hash";
import { encodeAnchorValue } from "../../utils/anchors";
import { FlashcardSynchronizer, type SyncResult } from "../FlashcardSynchronizer";

const DECK = "deck_code";
const NOW = "2026-12-01T00:00:00.000Z";
const REVIEWED = "2026-12-10T00:00:00.000Z";
const PROFILE: DeckProfile = {
  ...DEFAULT_DECK_PROFILE,
  id: DEFAULT_PROFILE_ID,
  clozeEnabled: true,
  created: NOW,
  modified: NOW,
};
const FRONT = "When is this true?";
const CODE = "```python\nif a == b and b == c:\n    print(\"same\")\n```";

let db: Database;

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(CREATE_TABLES_SQL);
  db.run(
    "INSERT INTO decks (id, name, filepath, tag, profile_id, created, modified) VALUES (?, ?, ?, '#decks', ?, ?, ?)",
    [DECK, DECK, `${DECK}.md`, DEFAULT_PROFILE_ID, NOW, NOW]
  );
});

afterEach(() => db.close());

const note = (body: string): string => `## ${FRONT}\n\n${body}\n`;

function sync(body: string): SyncResult {
  return new FlashcardSynchronizer(db).syncFlashcardsForDeck({
    deckId: DECK,
    deckName: DECK,
    deckFilepath: `${DECK}.md`,
    deckConfig: PROFILE,
    fileContent: note(body),
    clozeEnabled: true,
  });
}

interface OldCloze {
  text: string;
  order: number;
  anchor?: string;
  stability?: number;
  reviewed?: string;
}

/** A card as a version that read highlights in code blocks stored it; one with a stability has a review. */
function oldCloze(back: string, { text, order, anchor, stability, reviewed = REVIEWED }: OldCloze): string {
  const id = generateClozeFlashcardId(FRONT, text, order);
  db.run(
    `INSERT INTO flashcards (id, deck_id, front, back, type, source_file, content_hash, breadcrumb, notes,
       cloze_text, cloze_order, hint, state, due_date, interval, repetitions, difficulty, stability, lapses,
       last_reviewed, created, modified, tags, anchor)
     VALUES (?, ?, ?, ?, 'cloze', ?, ?, '', '', ?, ?, '', ?, ?, ?, ?, 5, ?, 0, ?, ?, ?, '', ?)`,
    [
      id, DECK, FRONT, back, `${DECK}.md`, generateContentHash(`${back}::${text}`), text, order,
      stability ? "review" : "new", NOW, stability ? 4320 : 0, stability ? 1 : 0, stability ?? 2.5,
      stability ? reviewed : null, NOW, NOW, anchor ?? null,
    ]
  );
  if (stability) {
    db.run(
      `INSERT INTO review_logs (id, flashcard_id, last_reviewed_at, reviewed_at, rating, rating_label,
         old_state, new_state, new_stability, old_interval_minutes, new_interval_minutes, old_due_at,
         new_due_at, elapsed_days, retrievability, request_retention, maximum_interval_days,
         min_minutes, fsrs_weights_version, scheduler_version)
       VALUES (?, ?, ?, ?, 3, 'good', 'new', 'review', ?, 0, 4320, ?, ?, 0, 1, 0.9, 36500, 1, 'test', 'test')`,
      [`log_${id}`, id, reviewed, reviewed, stability, reviewed, reviewed]
    );
  }
  return id;
}

interface Row {
  id: string;
  type: string;
  text: string | null;
  order: number | null;
  stability: number;
  reviewed: string | null;
  modified: string;
}

function rows(): Row[] {
  const result = db.exec(
    "SELECT id, type, cloze_text, cloze_order, stability, last_reviewed, modified FROM flashcards ORDER BY cloze_order"
  );
  return (result[0]?.values ?? []).map(([id, type, text, order, stability, reviewed, modified]) => ({
    id: id as string,
    type: type as string,
    text: text as string | null,
    order: order as number | null,
    stability: stability as number,
    reviewed: reviewed as string | null,
    modified: modified as string,
  }));
}

function logCount(flashcardId: string): number {
  return db.exec("SELECT COUNT(*) FROM review_logs WHERE flashcard_id = ?", [flashcardId])[0].values[0][0] as number;
}

const packed = (...ids: string[]): string => encodeAnchorValue("p", ids) ?? "";
const token = (...ids: string[]): string => `%%dk:c:${packed(...ids)}%%`;

describe("notes synced while highlights in code blocks made cards", () => {
  it("turns an unreviewed mistaken card into the heading card", () => {
    oldCloze(CODE, { text: " b and b ", order: 0 });

    sync(CODE);

    expect(rows()).toMatchObject([{ id: generateFlashcardId(FRONT), type: "header-paragraph", text: null, order: null }]);
  });

  it("keeps the id, state and reviews of untokened clozes on both sides of the block", () => {
    const back = `==One== first.\n\n${CODE}\n\nThen ==two== and ==three==.`;
    const one = oldCloze(back, { text: "One", order: 0, stability: 11 });
    const mistaken = oldCloze(back, { text: " b and b ", order: 1, stability: 99 });
    const two = oldCloze(back, { text: "two", order: 2, stability: 22 });
    const three = oldCloze(back, { text: "three", order: 3, stability: 33 });

    sync(back);

    expect(rows()).toMatchObject([
      { id: one, text: "One", order: 0, stability: 11, reviewed: REVIEWED },
      { id: two, text: "two", order: 1, stability: 22, reviewed: REVIEWED },
      { id: three, text: "three", order: 2, stability: 33, reviewed: REVIEWED },
    ]);
    expect([one, mistaken, two, three].map(logCount)).toEqual([1, 1, 1, 1]);
  });

  it("keeps stamped clozes, and leaves `modified` alone so reviews from other devices still apply", () => {
    const back = `${CODE}\n\nThen ==two== and ==three==.`;
    const ids = [
      generateClozeFlashcardId(FRONT, "two", 1),
      generateClozeFlashcardId(FRONT, "three", 2),
    ];
    const value = packed(...ids);
    const mistaken = generateClozeFlashcardId(FRONT, " b and b ", 0);
    oldCloze(back, { text: " b and b ", order: 0, stability: 99, anchor: `c:${packed(mistaken)}#0` });
    oldCloze(back, { text: "two", order: 1, stability: 22, anchor: `c:${value}#0` });
    oldCloze(back, { text: "three", order: 2, stability: 33, anchor: `c:${value}#1` });

    const stamped = `${CODE.replace("b == c:", `b == c: ${token(mistaken)}`)}\n\nThen ==two== and ==three==. ${token(...ids)}`;
    sync(stamped);

    expect(rows()).toMatchObject([
      { id: ids[0], text: "two", order: 0, stability: 22, reviewed: REVIEWED, modified: NOW },
      { id: ids[1], text: "three", order: 1, stability: 33, reviewed: REVIEWED, modified: NOW },
    ]);
    expect(sync(stamped).operationsCount).toBe(0);
  });

  it("keeps two deletions with the same text apart", () => {
    const back = `${CODE}\n\nFirst ==same==.\nSecond ==same==.`;
    const first = oldCloze(back, { text: "same", order: 1, stability: 11 });
    const second = oldCloze(back, { text: "same", order: 2, stability: 22 });

    sync(back);

    expect(rows()).toMatchObject([
      { id: first, order: 0, stability: 11 },
      { id: second, order: 1, stability: 22 },
    ]);
  });
});

describe("the progress of a reviewed mistaken card", () => {
  const heading = generateFlashcardId(FRONT);
  const mistaken = generateClozeFlashcardId(FRONT, " b and b ", 0);
  const stampedCode = CODE.replace("b == c:", `b == c: ${token(mistaken)}`);

  it.each([
    ["without a token", CODE, undefined],
    ["with a token", stampedCode, `c:${packed(mistaken)}#0`],
  ])("goes to the heading card, %s", (_name, body, anchor) => {
    oldCloze(CODE, { text: " b and b ", order: 0, stability: 42, anchor });

    sync(body);

    expect(rows()).toMatchObject([
      { id: heading, type: "header-paragraph", text: null, order: null, stability: 42, reviewed: REVIEWED },
    ]);
    expect([heading, mistaken].map(logCount)).toEqual([1, 0]);
    expect(sync(body).operationsCount).toBe(0);
  });

  it("is the last reviewed one's when a section made several", () => {
    const back = "```python\nif a == b and b == c:\n    pass\nif d == e or e == f:\n    pass\n```";
    const early = oldCloze(back, { text: " b and b ", order: 0, stability: 11, reviewed: "2026-12-05T00:00:00.000Z" });
    oldCloze(back, { text: " e or e ", order: 1, stability: 22, reviewed: "2026-12-12T00:00:00.000Z" });

    sync(back);

    expect(rows()).toMatchObject([{ id: heading, stability: 22, reviewed: "2026-12-12T00:00:00.000Z" }]);
    expect([heading, early].map(logCount)).toEqual([1, 1]);
  });

  it("goes to the heading card after its text was edited too", () => {
    oldCloze(CODE, { text: " b and b ", order: 0, stability: 42 });

    sync(CODE.replace("same", "equal"));

    expect(rows()).toMatchObject([{ id: heading, stability: 42, reviewed: REVIEWED }]);
  });

  it.each([
    ["2026-12-08T00:00:00.000Z", { stability: 42, reviewed: REVIEWED }],
    ["2026-12-14T00:00:00.000Z", { stability: 7, reviewed: "2026-12-14T00:00:00.000Z" }],
  ])("joins a heading card another device made and reviewed on %s, the newer review counting", (reviewed, expected) => {
    sync(CODE);
    db.run("UPDATE flashcards SET state = 'review', stability = 7, last_reviewed = ?", [reviewed]);
    oldCloze(CODE, { text: " b and b ", order: 0, stability: 42 });

    sync(CODE);

    expect(rows()).toMatchObject([{ id: heading, type: "header-paragraph", ...expected }]);
    expect(logCount(heading)).toBe(1);
  });

  it("stays behind when the user takes a real cloze's markers away", () => {
    const cloze = oldCloze("It is ==true==.", { text: "true", order: 0, stability: 42 });

    sync("It is true.");

    expect(rows()).toMatchObject([{ id: heading, type: "header-paragraph", reviewed: null }]);
    expect(logCount(cloze)).toBe(1);
  });
});

describe("clozes in a code block", () => {
  const code = (...lines: string[]): string => ["```python", ...lines, "```"].join("\n");

  it("keeps the progress of the ones an earlier version stored", () => {
    const back = code("x = ==5==", "if x == 5 and y == 6:", "    ==break==");
    const five = oldCloze(back, { text: "5", order: 0, stability: 11 });
    oldCloze(back, { text: " 5 and y ", order: 1, stability: 99 });
    const stop = oldCloze(back, { text: "break", order: 2, stability: 22 });

    sync(back);

    expect(rows()).toMatchObject([
      { id: five, text: "5", order: 0, stability: 11, reviewed: REVIEWED },
      { id: stop, text: "break", order: 1, stability: 22, reviewed: REVIEWED },
    ]);
  });

  it("keeps their progress when one is added before them", () => {
    const back = code("x = 4", "y = ==5==", "z = ==6==");
    const five = oldCloze(back, { text: "5", order: 0, stability: 11 });
    const six = oldCloze(back, { text: "6", order: 1, stability: 22 });

    sync(back.replace("x = 4", "x = ==4=="));

    expect(rows()).toMatchObject([
      { text: "4", order: 0, reviewed: null },
      { text: "5", order: 1, stability: 11, reviewed: REVIEWED },
      { text: "6", order: 2, stability: 22, reviewed: REVIEWED },
    ]);
    expect([five, six].map(logCount)).toEqual([0, 0]);
    expect(rows().map((row) => logCount(row.id))).toEqual([0, 1, 1]);
  });
});
