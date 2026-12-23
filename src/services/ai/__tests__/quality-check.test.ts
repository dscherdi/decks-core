import { parseVerdicts, type CardVerdict, type RubricCode } from "../critique-prompt";
import { fixActionFor } from "../fixes";
import { wordingOf, worthOf } from "../quality-check";

const verdict = (codes: RubricCode[], fix = "", said: CardVerdict["verdict"] = "flagged"): CardVerdict => ({ id: "a", verdict: said, codes, fix });

describe("what a verdict says", () => {
  const wording = verdict(["misleading"], "WHY: Only for\ndiscrete ones.\nFRONT: New?");
  const worth = verdict(["side_detail"], "WHY: An anecdote.");

  it("comes back from the stored text", () => {
    expect(wordingOf(wording)).toEqual({ code: "misleading", why: "Only for\ndiscrete ones.", front: "New?" });
    expect(worthOf(worth)).toEqual({ code: "side_detail", why: "An anecdote." });
    expect(worthOf(verdict(["trivial"], "Ask why instead."))).toEqual({ code: "trivial", why: "Ask why instead." });
    const others = [verdict(["wrong_fact", "misleading"], "WRONG: No.\nBACK: 3"), verdict(["two_facts"], "Split it."), verdict([], "", "pass"), undefined, verdict([], "?")];
    for (const other of others) {
      expect(wordingOf(other)).toBeNull();
      expect(worthOf(other)).toBeNull();
    }
    expect([wordingOf(worth), worthOf(wording)]).toEqual([null, null]);
  });

  it("offers no fix for a wording or a card not worth it, and still one for another fault", () => {
    expect(fixActionFor(["misleading", "two_facts"])).toBeNull();
    expect(fixActionFor(["trivial"])).toBeNull();
    expect(fixActionFor(["two_facts", "side_detail"])).toBe("split");
  });

  it("cannot be claimed by the rubric", () => {
    expect(parseVerdicts("ID: a\nVERDICT: pass\nCODES: unclear, side_detail\nFIX: x")).toEqual([{ id: "a", verdict: "pass", codes: [], fix: "" }]);
  });
});
