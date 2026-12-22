import type { Flashcard } from "../../database/types";
import { backForRenamedCard } from "../card-edit";

const card = (over: Partial<Flashcard> = {}): Flashcard =>
  ({ id: "card_1", type: "header-paragraph", front: "Osmosis", back: "Water", ...over }) as Flashcard;

describe("backForRenamedCard", () => {
  it("gives the new back when both sides changed", () => {
    expect(backForRenamedCard(card(), { type: "header-paragraph", front: "Diffusion", back: " Spread \n" })).toBe("Spread");
  });

  it("is not needed when one side stayed", () => {
    expect(backForRenamedCard(card(), { type: "header-paragraph", front: "Osmosis", back: "Spread" })).toBeNull();
    expect(backForRenamedCard(card(), { type: "header-paragraph", front: "Diffusion", back: "Water" })).toBeNull();
  });

  it("leaves clozes and reverse cards alone", () => {
    expect(backForRenamedCard(card({ type: "cloze" }), { type: "cloze", front: "Diffusion" })).toBeNull();
    expect(backForRenamedCard(card({ id: "rcard_1" }), { type: "header-paragraph", front: "a", back: "b" })).toBeNull();
  });
});
