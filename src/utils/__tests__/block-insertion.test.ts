import { blockInsertion } from "../block-insertion";

const TABLE = "| a | b |\n| --- | --- |\n| c | d |";

function put(text: string, from: number, to = from): string {
  const { from: start, to: end, insert, caret } = blockInsertion(text, from, to, "![[x.png]]");
  const result = text.slice(0, start) + insert + text.slice(end);
  expect(result.slice(0, caret).endsWith("![[x.png]]")).toBe(true);
  return result;
}

describe("blockInsertion", () => {
  it("gives the block lines of its own", () => {
    expect(put("", 0)).toBe("![[x.png]]");
    expect(put("one two", 4)).toBe("one \n![[x.png]]\ntwo");
    expect(put("one\ntwo", 0)).toBe("![[x.png]]\none\ntwo");
    expect(put("one two", 0, 7)).toBe("![[x.png]]");
  });

  it("goes below the table it was asked for in", () => {
    expect(put(TABLE, TABLE.length)).toBe(`${TABLE}\n\n![[x.png]]`);
    expect(put(`${TABLE}\n\nend`, 4)).toBe(`${TABLE}\n\n![[x.png]]\n\nend`);
    expect(put(`${TABLE}\n`, TABLE.length + 1)).toBe(`${TABLE}\n\n![[x.png]]`);
  });
});
