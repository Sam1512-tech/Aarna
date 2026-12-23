import { describe, expect, it } from "vitest";
import { highlightParts, matchesSearch, searchWords } from "./search";

const finds = (query: string, ...texts: Array<string | null>) =>
  matchesSearch(searchWords(query), ...texts);

describe("searchWords", () => {
  it("splits on spaces and punctuation, lowercases, and drops repeats", () => {
    expect(searchWords("  Black,  Aura-dress. BLACK ")).toEqual(["black", "aura", "dress"]);
  });

  it("gives no words for blank or punctuation-only text", () => {
    expect(searchWords("   ")).toEqual([]);
    expect(searchWords("...!")).toEqual([]);
  });

  it("keeps words in Indian scripts whole", () => {
    expect(searchWords("हिन्दी ड्रेस")).toEqual(["हिन्दी", "ड्रेस"]);
  });
});

describe("matchesSearch", () => {
  const title = "Black Aura Dress";

  it.each(["black dress", "aura black", "black  aura", "Black Aura Dress.", "dress", "aur"])(
    "finds the piece for %j",
    (query) => expect(finds(query, title, "Linen", "Dresses")).toBe(true),
  );

  it("needs every word, not just one", () => {
    expect(finds("white dress", title, "Linen", "Dresses")).toBe(false);
  });

  it("lets each word come from a different place: title, fabric, category", () => {
    expect(finds("linen black", title, "Linen", "Dresses")).toBe(true);
    expect(finds("black dresses", title, "Linen", "Dresses")).toBe(true);
    expect(finds("dresses", title, null, "Dresses")).toBe(true);
  });

  it("copes with a missing fabric or category", () => {
    expect(finds("black", title, null, null)).toBe(true);
    expect(finds("null", title, null, null)).toBe(false);
  });

  it("doesn't join the end of one text to the start of the next", () => {
    expect(finds("dresslinen", "Dress", "Linen")).toBe(false);
  });

  it("finds nothing when no real word was typed", () => {
    expect(finds("...", title)).toBe(false);
  });
});

describe("highlightParts", () => {
  const marked = (text: string, query: string) =>
    highlightParts(text, searchWords(query))
      .map((p) => (p.match ? `[${p.text}]` : p.text))
      .join("");

  it("marks every searched word, keeping the original letters", () => {
    expect(marked("Black Aura Dress", "dress black")).toBe("[Black] Aura [Dress]");
  });

  it("prefers the longer word", () => {
    expect(marked("Dresses", "dress dresses")).toBe("[Dresses]");
  });

  it("leaves the text alone when nothing was searched or nothing matches", () => {
    expect(highlightParts("Black Aura Dress", [])).toEqual([{ text: "Black Aura Dress", match: false }]);
    expect(marked("Black Aura Dress", "linen")).toBe("Black Aura Dress");
  });
});
