import { buildExamPool, drawExamQuestions, ExamAttempt } from "../ExamAttempt";
import { judgePending, judgeTimeoutMs, TYPED_PER_REQUEST, type ExamJudge, type ExamJudgement } from "../ExamJudging";
import { localMeaningVerdict, numericAnswerVerdict } from "../ExamGrading";
import { DEFAULT_EXAM_SETTINGS, parseExamSettings } from "../../database/types";
import type { ExamSettings, Flashcard } from "../../database/types";
import { AiGradingService } from "../ai/AiGradingService";
import { parseGradeVerdicts } from "../ai/grading";
import type { HttpClient } from "../ai/HttpClient";

let n = 0;
function card(partial: Partial<Flashcard>): Flashcard {
  n++;
  return {
    id: `card_${n}`,
    deckId: "deck_exam",
    front: `Question ${n}?`,
    back: "Answer.",
    type: "header-paragraph",
    sourceFile: "t.md",
    contentHash: "h",
    breadcrumb: "",
    notes: "",
    tags: [],
    hint: "",
    clozeText: null,
    clozeOrder: null,
    sourceNodeId: null,
    anchor: null,
    state: "new",
    dueDate: new Date().toISOString(),
    interval: 0,
    repetitions: 0,
    difficulty: 5,
    stability: 0,
    lapses: 0,
    lastReviewed: null,
    created: new Date().toISOString(),
    modified: new Date().toISOString(),
    ...partial,
  } as Flashcard;
}

function attemptFor(cards: Flashcard[], overrides: Partial<ExamSettings> = {}): ExamAttempt {
  const s = { ...DEFAULT_EXAM_SETTINGS, shuffleQuestions: false, selectionMode: "sequential" as const, typedGrading: "meaning" as const, ...overrides };
  const pool = buildExamPool(cards, new Map([["deck_exam", true]]), s.typedGrading);
  return new ExamAttempt({
    questions: drawExamQuestions(pool.eligible, s),
    settings: s,
    deckKey: "deck_exam",
    deckKind: "file",
  });
}

const typed = (text: string) => ({ kind: "typed" as const, text, selfVerdict: null });
const picture = (dataBase64: string) => ({
  kind: "picture" as const,
  image: { mimeType: "image/png", dataBase64 },
  label: "Drawing",
  selfVerdict: null,
});
const verdicts = (entries: Record<string, ExamJudgement>) => new Map(Object.entries(entries));

describe("meaning grading settings", () => {
  it("parses the mode and leaves out only a back without text", () => {
    expect(parseExamSettings('{"typedGrading":"meaning"}').typedGrading).toBe("meaning");
    const long = "x".repeat(300);
    const tolerant = buildExamPool([card({ back: long })], new Map([["deck_exam", true]]), "tolerant");
    const meaning = buildExamPool([card({ back: long })], new Map([["deck_exam", true]]), "meaning");
    expect(tolerant.eligible).toHaveLength(0);
    expect(meaning.eligible).toHaveLength(1);
    const essay = buildExamPool([card({ back: "y ".repeat(5000) })], new Map([["deck_exam", true]]), "meaning");
    expect(essay.eligible).toHaveLength(1);
    const pictureOnly = buildExamPool([card({ back: "![[heart.png]]" })], new Map([["deck_exam", true]]), "meaning");
    expect(pictureOnly.skipped[0]?.reason).toBe("answer-too-long");
  });
});

describe("numericAnswerVerdict", () => {
  it("settles values and leaves the rest", () => {
    expect(numericAnswerVerdict("3,5 m/s", "3.5 m/s")).toBe(true);
    expect(numericAnswerVerdict("1067", "1066")).toBe(false);
    expect(numericAnswerVerdict("3.5 km", "3.5 m")).toBeNull();
    expect(numericAnswerVerdict("the Normans", "1066")).toBeNull();
    expect(numericAnswerVerdict("1066", "The battle was fought in 1066 near Hastings")).toBeNull();
  });
});

describe("localMeaningVerdict", () => {
  it("settles only what is certain and leaves wrong-looking answers to the backend", () => {
    expect(localMeaningVerdict("", "Paris")).toEqual({ correct: false, method: "meaning" });
    expect(localMeaningVerdict("paris!", "Paris")).toEqual({ correct: true, method: "exact" });
    expect(localMeaningVerdict("mitochondrion", "The mitochondrion")).toEqual({ correct: true, method: "exact" });
    expect(localMeaningVerdict("ilium", "ileum")).toBeNull();
    expect(localMeaningVerdict("Mass is not conserved", "Mass is conserved")).toBeNull();
    expect(localMeaningVerdict("が", "か")).toBeNull();
    expect(localMeaningVerdict("1066", "1066 AD")).toEqual({ correct: true, method: "numeric" });
    expect(localMeaningVerdict("1067", "1066")).toBeNull();
    expect(localMeaningVerdict("It ended in 1944", "It ended in 1945")).toBeNull();
    expect(localMeaningVerdict("Lyon", "Paris")).toBeNull();
  });

  it("asks about a sign, power or index that differs", () => {
    expect(localMeaningVerdict("x = -3", "x = 3")).toBeNull();
    expect(localMeaningVerdict("n-1", "n+1")).toBeNull();
    expect(localMeaningVerdict("x^2", "x_2")).toBeNull();
    expect(localMeaningVerdict("f(x)", "$f'(x)$")).toBeNull();
    expect(localMeaningVerdict("n", "n!")).toBeNull();
    expect(localMeaningVerdict("a_1", "$a_1$")).toEqual({ correct: true, method: "exact" });
    expect(localMeaningVerdict("3,5 m/s", "3.5 m/s")).toEqual({ correct: true, method: "exact" });
  });

  it("reads past the marks of a formatted back", () => {
    expect(localMeaningVerdict("paris", "**Paris**.")).toEqual({ correct: true, method: "exact" });
    expect(localMeaningVerdict("The mitochondrion", "The _mitochondrion_")).toEqual({ correct: true, method: "exact" });
    expect(localMeaningVerdict("xs.length", "`xs.length`")).toEqual({ correct: true, method: "exact" });
  });

  it("compares code as written", () => {
    expect(localMeaningVerdict("xs . length", "xs.length")).toEqual({ correct: true, method: "exact" });
    expect(localMeaningVerdict("xs.length()", "xs.length")).toBeNull();
  });
});

describe("ExamAttempt under meaning grading", () => {
  it("settles empty, close and numeric answers locally and asks about the rest", () => {
    const attempt = attemptFor([
      card({ back: "The mitochondrion" }),
      card({ back: "1066 AD" }),
      card({ back: "Photosynthesis" }),
      card({ back: "Osmosis" }),
    ]);
    attempt.setAnswer(0, typed("mitochondrion"));
    attempt.setAnswer(1, typed("1066"));
    attempt.setAnswer(2, typed("plants turning light into sugar"));
    attempt.setAnswer(3, typed(""));

    const pending = attempt.pendingJudgements();
    expect(pending.map((p) => p.id)).toEqual(["2"]);
    expect(pending[0]).toMatchObject({ expected: "Photosynthesis", given: "plants turning light into sugar" });

    const { outcomes } = attempt.finish();
    expect(outcomes.map((o) => [o.isCorrect, o.gradingMethod])).toEqual([
      [true, "exact"],
      [true, "numeric"],
      [false, "meaning"],
      [false, "meaning"],
    ]);
  });

  it("binds a judgement to the text it judged", () => {
    const attempt = attemptFor([card({ back: "Photosynthesis" })]);
    attempt.setAnswer(0, typed("light to sugar"));
    attempt.applyJudgement(0, "light to sugar", true);
    expect(attempt.needsSelfVerdict(0)).toBe(false);
    expect(attempt.finish().outcomes[0]).toMatchObject({ isCorrect: true, gradingMethod: "meaning" });

    attempt.setAnswer(0, typed("respiration"));
    expect(attempt.pendingJudgements().map((p) => p.id)).toEqual(["0"]);
    attempt.applyJudgement(0, "light to sugar", true);
    expect(attempt.needsSelfVerdict(0)).toBe(true);
  });

  it("falls back to the student's own verdict", () => {
    const attempt = attemptFor([card({ back: "Photosynthesis" })]);
    attempt.setAnswer(0, typed("light to sugar"));
    attempt.setSelfVerdict(0, true);
    expect(attempt.pendingJudgements()).toEqual([]);
    expect(attempt.finish().outcomes[0]).toMatchObject({ isCorrect: true, gradingMethod: "self" });
  });

  it("sends the cloze sentence with the target marked, and the whole back of a plain card as written", () => {
    const cloze = card({ type: "cloze", back: "The ==mitochondrion== makes ==ATP== from $x_1$.", clozeText: "mitochondrion", clozeOrder: 0 });
    const plain = card({ back: "Photosynthesis\n\nPlants turn **light** into sugar: $a_1 * b_2$." });
    const attempt = attemptFor([cloze, plain]);
    attempt.setAnswer(0, typed("powerhouse"));
    attempt.setAnswer(1, typed("making food from light"));
    const [c, p] = attempt.pendingJudgements();
    expect(c.prompt).toContain("The [____] makes ____ from $x_1$.");
    expect(p.expected).toBe("Photosynthesis\n\nPlants turn **light** into sugar: $a_1 * b_2$.");
    expect([c.context, p.context]).toEqual([undefined, undefined]);
  });

  it("keeps every field within what the backend reads", () => {
    const long = "w ".repeat(6000);
    const cloze = card({ type: "cloze", back: `${long}==here== ${long}`, clozeText: "here", clozeOrder: 0 });
    const plain = card({ front: long, back: long });
    const attempt = attemptFor([cloze, plain]);
    attempt.setAnswer(0, typed("there"));
    attempt.setAnswer(1, typed("z ".repeat(6000)));
    const [c, p] = attempt.pendingJudgements();
    expect(c.prompt).toHaveLength(4000);
    expect(c.prompt).toContain("[____]");
    expect([p.prompt.length, p.expected.length, p.given.length]).toEqual([4000, 6000, 6000]);
    attempt.applyJudgement(1, p.given, true);
    expect(attempt.needsSelfVerdict(1)).toBe(false);
  });

  it("keeps the first line and the length limit for the string modes", () => {
    const attempt = attemptFor([card({ back: "**Paris**\n\nIt lies on the Seine." })], { typedGrading: "tolerant" });
    expect(attempt.questions[0].expectedAnswer).toBe("Paris");
  });

  it("asks for nothing under other modes", () => {
    const attempt = attemptFor([card({ back: "Photosynthesis" })], { typedGrading: "tolerant" });
    attempt.setAnswer(0, typed("light to sugar"));
    expect(attempt.pendingJudgements()).toEqual([]);
    expect(attempt.needsSelfVerdict(0)).toBe(false);
  });
});

describe("judgePending", () => {
  const cards = () => [card({ back: "Photosynthesis" }), card({ back: "Osmosis" }), card({ back: "Diffusion" })];

  it("applies verdicts and returns what stays unsure", async () => {
    const attempt = attemptFor(cards());
    attempt.setAnswer(0, typed("light to sugar"));
    attempt.setAnswer(1, typed("water through a membrane"));
    attempt.setAnswer(2, typed("spreading out"));
    const judge: ExamJudge = async () =>
      verdicts({ "0": { verdict: "correct" }, "1": { verdict: "unsure" }, "2": { verdict: "incorrect" } });
    expect(await judgePending(attempt, judge)).toEqual({ unresolved: [1], failed: false });
    expect(attempt.finish().outcomes.map((o) => o.isCorrect)).toEqual([true, false, false]);
  });

  it("hands everything to the student when there is no judge or it fails", async () => {
    const attempt = attemptFor(cards());
    attempt.setAnswer(0, typed("light to sugar"));
    attempt.setAnswer(2, typed("spreading out"));
    expect(await judgePending(attempt, null)).toEqual({ unresolved: [0, 2], failed: true });
    const failing: ExamJudge = async () => {
      throw new Error("offline");
    };
    expect(await judgePending(attempt, failing, [2])).toEqual({ unresolved: [2], failed: true });
  });

  it("carries the note to a wrong answer's outcome only", async () => {
    const attempt = attemptFor(cards());
    attempt.setAnswer(0, typed("light to sugar"));
    attempt.setAnswer(1, typed("water moving"));
    const judge: ExamJudge = async () =>
      verdicts({ "0": { verdict: "correct", note: "Fine." }, "1": { verdict: "incorrect", note: "The membrane is missing." } });
    await judgePending(attempt, judge);
    const { outcomes, answers } = attempt.finish();
    expect(outcomes.map((o) => o.note)).toEqual([undefined, "The membrane is missing.", undefined]);
    expect(Object.keys(answers[1])).not.toContain("note");
  });

  it("sends each picture alone and typed answers together", async () => {
    const attempt = attemptFor([...cards(), ...cards()]);
    attempt.setAnswer(0, typed("light to sugar"));
    attempt.setAnswer(1, picture("AAAA"));
    attempt.setAnswer(2, typed("spreading out"));
    attempt.setAnswer(3, picture("BBBB"));
    const requests: string[][] = [];
    const judge: ExamJudge = async (items) => {
      requests.push(items.map((i) => i.id));
      return new Map();
    };
    await judgePending(attempt, judge);
    expect(requests).toEqual([["0", "2"], ["1"], ["3"]]);
    const item = attempt.pendingJudgements([1])[0];
    expect(item).toMatchObject({ given: "", image: { mimeType: "image/png", dataBase64: "AAAA" } });
  });

  it("splits many typed answers over several requests", async () => {
    const many = Array.from({ length: TYPED_PER_REQUEST + 3 }, () => card({ back: "Photosynthesis" }));
    const attempt = attemptFor(many);
    many.forEach((_c, i) => attempt.setAnswer(i, typed("light to sugar")));
    const sizes: number[] = [];
    await judgePending(attempt, async (items) => {
      sizes.push(items.length);
      return verdicts(Object.fromEntries(items.map((i) => [i.id, { verdict: "correct" as const }])));
    });
    expect(sizes).toEqual([TYPED_PER_REQUEST, 3]);
    expect(attempt.finish().session.correctCount).toBe(many.length);
  });

  it("stores what was read from a picture, and its name where nothing was read", async () => {
    const attempt = attemptFor(cards());
    attempt.setAnswer(0, picture("AAAA"));
    attempt.setAnswer(1, picture("BBBB"));
    attempt.setAnswer(2, picture("CCCC"));
    const judge: ExamJudge = async (items) => {
      if (items[0].id === "2") throw new Error("offline");
      return items[0].id === "0"
        ? verdicts({ "0": { verdict: "incorrect", read: "2 + 2 = 5", note: "It is 4." } })
        : verdicts({ "1": { verdict: "unsure", read: "a smudge" } });
    };
    expect(await judgePending(attempt, judge)).toEqual({ unresolved: [1, 2], failed: true });
    attempt.setSelfVerdict(1, true);
    attempt.setSelfVerdict(2, false);
    const { outcomes, answers } = attempt.finish();
    expect(answers.map((a) => [a.givenAnswer, a.gradingMethod, a.isCorrect])).toEqual([
      ["2 + 2 = 5", "meaning", false],
      ["a smudge", "self", true],
      ["Drawing", "self", false],
    ]);
    expect(JSON.stringify(answers)).not.toContain("AAAA");
    expect(outcomes[0]).toMatchObject({ note: "It is 4.", read: true, image: { dataBase64: "AAAA" } });
    expect(outcomes[2].read).toBe(false);
  });

  it("leaves a picture that could not be encoded to the student", async () => {
    const attempt = attemptFor(cards());
    attempt.setAnswer(0, picture(""));
    expect(await judgePending(attempt, async () => new Map())).toEqual({ unresolved: [0], failed: false });
  });

  it("drops a picture's verdict once it was drawn again, and verdicts that come too late", async () => {
    const attempt = attemptFor(cards());
    attempt.setAnswer(0, picture("AAAA"));
    await judgePending(attempt, async () => {
      attempt.setAnswer(0, picture("DDDD"));
      return verdicts({ "0": { verdict: "correct" } });
    });
    expect(attempt.needsSelfVerdict(0)).toBe(true);
    const controller = new AbortController();
    await judgePending(
      attempt,
      async () => {
        controller.abort();
        return verdicts({ "0": { verdict: "correct" } });
      },
      [0],
      controller.signal
    );
    expect(attempt.needsSelfVerdict(0)).toBe(true);
  });

  it("waits longer for pictures, and longer still for many", () => {
    const text = { id: "0", prompt: "Q", expected: "A", given: "a" };
    const drawn = { ...text, given: "", image: { mimeType: "image/png", dataBase64: "AAAA" } };
    const waits = [[text], [text, text], [drawn], Array.from({ length: 9 }, () => drawn)].map(judgeTimeoutMs);
    expect(waits).toEqual([10_000, 15_000, 30_000, 50_000]);
  });
});

describe("pictures under self grading", () => {
  it("asks the student and never the backend", () => {
    const attempt = attemptFor([card({ back: "First line.\n\nSecond line." })], { typedGrading: "self" });
    attempt.setAnswer(0, picture("AAAA"));
    expect(attempt.isAnswered(0)).toBe(true);
    expect(attempt.pendingJudgements()).toEqual([]);
    expect(attempt.needsSelfVerdict(0)).toBe(true);
    expect(attempt.questions[0]).toMatchObject({ expectedAnswer: "First line.", wholeAnswer: "First line.\n\nSecond line." });
    attempt.setSelfVerdict(0, true);
    expect(attempt.finish().answers[0]).toMatchObject({
      givenAnswer: "Drawing",
      correctAnswer: "First line.\n\nSecond line.",
      isCorrect: true,
      gradingMethod: "self",
    });
  });
});

describe("AiGradingService", () => {
  const items = [{ id: "0", prompt: "Q?", expected: "A", given: "a" }];

  it("posts the answers under the grading sentinel and keeps only asked ids", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const http: HttpClient = {
      request: async (req) => {
        sent.push(JSON.parse(String(req.body)) as Record<string, unknown>);
        const content = JSON.stringify({ verdicts: [{ id: "0", verdict: "incorrect", note: "It is B.", read: " " }, { id: "9", verdict: "correct" }] });
        return { status: 200, text: JSON.stringify({ choices: [{ message: { content } }] }), headers: {} };
      },
    } as HttpClient;
    const out = await new AiGradingService(http).grade({ provider: "decks-pro", model: "decks-tier-fast", apiKey: "dk_x" }, items);
    expect([...out]).toEqual([["0", { verdict: "incorrect", note: "It is B." }]]);
    expect(sent[0]).toEqual({ model: "decks-grade", grade: { items } });
  });

  it("does nothing for other providers", async () => {
    const http = { request: jest.fn() } as unknown as HttpClient;
    const out = await new AiGradingService(http).grade({ provider: "openai", model: "x", apiKey: "k" }, items);
    expect(out.size).toBe(0);
    expect(http.request).not.toHaveBeenCalled();
  });

  it("parses only well-formed verdicts", () => {
    expect([...parseGradeVerdicts('{"verdicts":[{"id":"1","verdict":"unsure"},{"id":2,"verdict":"correct"},{"id":"3","verdict":"maybe"},{"id":"4","verdict":"correct","read":"x^2","note":7}]}')]).toEqual([
      ["1", { verdict: "unsure" }],
      ["4", { verdict: "correct", read: "x^2" }],
    ]);
    expect(parseGradeVerdicts("nope").size).toBe(0);
  });
});
