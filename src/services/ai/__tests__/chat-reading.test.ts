import { CHAT_SOURCE_CHARS, mapReading, rankUnits, readingTerms, type ReadingUnit } from "../chat-reading";

const filler = (topic: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${topic} sentence number ${i} with ordinary words in it.`).join(" ");

function book(): ReadingUnit[] {
  const pages: ReadingUnit[] = [];
  for (let n = 1; n <= 300; n++) {
    const chapter = n <= 100 ? "Cells" : n <= 200 ? "Genetics" : "Ecology";
    let text = filler(chapter, 20);
    if (n === 61) text += " The Calvin cycle fixes carbon dioxide using RuBisCO in the stroma.";
    if (n === 142) text += " Mendel crossed pea plants and found dominant and recessive alleles.";
    pages.push({ sourceKey: "pdf1", sourceTitle: "Biology", n, pdf: true, heading: chapter, text });
  }
  return pages;
}

describe("readingTerms", () => {
  it("folds accents and case and joins word forms", () => {
    expect(readingTerms("Zellen")).toEqual(readingTerms("zelle"));
    expect(readingTerms("Mitochondrial")).toEqual(readingTerms("mitochondria"));
    expect(readingTerms("Résumé")).toEqual(readingTerms("resume"));
  });

  it("drops common words and reads scripts without spaces in pairs", () => {
    expect(readingTerms("What is the cell")).toEqual(["cell"]);
    expect(readingTerms("光合作用")).toEqual(["光合", "合作", "作用"]);
  });
});

describe("rankUnits", () => {
  it("puts the page that names the term first", () => {
    const units = book();
    const [first] = rankUnits("Where does RuBisCO fix carbon?", units);
    expect(units[first.index].n).toBe(61);
  });

  it("favours pages the last answer cited when the question names nothing", () => {
    const units = book();
    const [first] = rankUnits("explain that again more simply", units, [{ sourceKey: "pdf1", n: 142 }]);
    expect(units[first.index].n).toBe(142);
  });
});

describe("mapReading", () => {
  it("sends a map of every part and the needed pages in full, within the budget", () => {
    const units = book();
    const total = units.reduce((n, u) => n + u.text.length, 0);
    expect(total).toBeGreaterThan(CHAT_SOURCE_CHARS);
    const reading = mapReading("What did Mendel find with pea plants?", units);
    expect(reading.source.length).toBeLessThanOrEqual(CHAT_SOURCE_CHARS + 400);
    expect(reading.source).toContain("Genetics");
    expect(reading.source).toContain("[p. 142]");
    expect(reading.read.pages).toContain(142);
    expect(reading.read.pages.length).toBeGreaterThan(1);
  });

  it("answers whole-source questions from the map alone", () => {
    const reading = mapReading("What did I miss?", book(), { whole: true });
    expect(reading.read.pages).toEqual([]);
    expect(reading.source).not.toContain("[p. ");
  });

  it("names note sections by number and heading", () => {
    const units: ReadingUnit[] = Array.from({ length: 40 }, (_, i) => ({
      sourceKey: "note:a.md",
      sourceTitle: "Lecture",
      n: i + 1,
      pdf: false,
      heading: i === 7 ? "Osmosis" : `Part ${i + 1}`,
      text: filler(i === 7 ? "Water moves across a membrane by osmosis." : "General", 60),
    }));
    const reading = mapReading("how does osmosis work", units, { budget: 20_000 });
    expect(reading.read.sections).toContain("§8 · Osmosis");
    expect(reading.source).toContain("[§8 · Osmosis]");
  });
});
