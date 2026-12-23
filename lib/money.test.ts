import { describe, expect, it } from "vitest";
import { paiseToRupeesInput, parseRupeesToPaise } from "./money";

describe("parseRupeesToPaise", () => {
  it.each([
    ["1999", 199900],
    ["1999.5", 199950],
    ["1999.50", 199950],
    ["1,999", 199900],
    ["1,999.50", 199950],
    ["1,00,000", 10000000],
    ["100,000", 10000000],
    ["12,34,567.89", 123456789],
    [" 1999 ", 199900],
    ["₹1,999", 199900],
    ["₹ 1999", 199900],
    ["Rs. 1999", 199900],
    ["rs 1999", 199900],
    ["0", 0],
    ["0.99", 99],
  ])("reads %j as %i paise", (text, paise) => {
    expect(parseRupeesToPaise(text)).toBe(paise);
  });

  // The old copies used parseFloat, which read "1,999" as 1 and "19x" as 19.
  it.each([
    "",
    "   ",
    "abc",
    "19x",
    "1999/-",
    "1 999",
    "1,99",
    "1,9999",
    ",999",
    "1999,",
    "1.999",
    "1999.",
    ".50",
    "-5",
    "+5",
    "1e3",
    "Infinity",
    "1999 2999",
    "99999999999",
  ])("refuses %j", (text) => {
    expect(parseRupeesToPaise(text)).toBeNull();
  });

  it("reads back what paiseToRupeesInput wrote", () => {
    for (const paise of [0, 1, 99, 199900, 199950, 259905]) {
      expect(parseRupeesToPaise(paiseToRupeesInput(paise))).toBe(paise);
    }
  });
});
