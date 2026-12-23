import { describe, expect, it } from "vitest";
import { sizePriceNote, variantChanges, variantFields } from "./variant-changes";

const saved = { color: "", sku: "DR001-STD-M", price: 259900, stock: 6, isActive: true };
const edit = (over: object) => variantChanges(saved, { ...variantFields(saved), ...over });

describe("variantChanges", () => {
  it("finds no change in a row nobody touched", () => {
    expect(edit({})).toEqual({ changes: null });
  });

  it("sends the price alone when only the price changed, never the stock", () => {
    expect(edit({ price: "1,999" })).toEqual({ changes: { price: 199900 } });
  });

  it("sends the stock this screen loaded with a stock change", () => {
    expect(edit({ stock: "8" })).toEqual({ changes: { stock: 8, expectedStock: 6 } });
  });

  it("does not count the same value written differently as a change", () => {
    expect(edit({ price: "2,599.00", stock: "06", color: "  ", sku: " DR001-STD-M " })).toEqual({
      changes: null,
    });
  });

  it("clears a colour with null and trims a new one", () => {
    expect(variantChanges({ ...saved, color: "maroon" }, variantFields(saved)).changes).toEqual({
      color: null,
    });
    expect(edit({ color: " maroon " }).changes).toEqual({ color: "maroon" });
  });

  it("switches a size off on its own", () => {
    expect(edit({ isActive: false })).toEqual({ changes: { isActive: false } });
  });

  it.each([{ price: "1,99" }, { price: "" }, { stock: "" }, { stock: "2.5" }, { sku: " " }])(
    "refuses %j",
    (over) => {
      const result = edit(over);
      expect(result.changes).toBeNull();
      expect(result.error).toBeTruthy();
    },
  );
});

describe("sizePriceNote", () => {
  it("says how many sizes followed the price and how many did not", () => {
    expect(sizePriceNote(199900, 5, 0)).toBe("5 sizes changed to ₹1,999.");
    expect(sizePriceNote(199900, 4, 1)).toBe(
      "4 sizes changed to ₹1,999. 1 size kept its own price. Change it under Sizes & tags.",
    );
    expect(sizePriceNote(199900, 0, 2)).toBe(
      "2 sizes kept their own price. Change them under Sizes & tags.",
    );
    expect(sizePriceNote(199900, 0, 0)).toBe("");
  });
});
