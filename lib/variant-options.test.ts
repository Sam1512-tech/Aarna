import { describe, expect, it } from "vitest";
import { isOptionAvailable, pickOption, type VariantOption } from "./variant-options";

const v = (size: string | null, color: string | null, stock: number): VariantOption => ({ size, color, stock });

// Only S/Red and M/Blue can be bought.
const crossed = [v("S", "Red", 2), v("S", "Blue", 0), v("M", "Red", 0), v("M", "Blue", 4), v("L", "Red", 0), v("L", "Blue", 0)];

describe("isOptionAvailable", () => {
  it("offers a size or colour that is in stock in any combination", () => {
    expect(isOptionAvailable(crossed, "size", "M")).toBe(true);
    expect(isOptionAvailable(crossed, "color", "Blue")).toBe(true);
  });

  it("doesn't offer one that is sold out in every combination, or unknown", () => {
    expect(isOptionAvailable(crossed, "size", "L")).toBe(false);
    expect(isOptionAvailable(crossed, "size", "XL")).toBe(false);
  });
});

describe("pickOption", () => {
  it("moves the colour when the new size is sold out in the current one", () => {
    expect(pickOption(crossed, { size: "S", color: "Red" }, "size", "M")).toEqual({ size: "M", color: "Blue" });
  });

  it("moves the size when the new colour is sold out in the current one", () => {
    expect(pickOption(crossed, { size: "S", color: "Red" }, "color", "Blue")).toEqual({ size: "M", color: "Blue" });
  });

  it("keeps the other choice when that combination is in stock", () => {
    const all = [v("S", "Red", 1), v("S", "Blue", 1), v("M", "Red", 1), v("M", "Blue", 1)];
    expect(pickOption(all, { size: "S", color: "Blue" }, "size", "M")).toEqual({ size: "M", color: "Blue" });
  });

  it("doesn't choose a colour for someone who hasn't picked one", () => {
    expect(pickOption(crossed, { size: null, color: null }, "size", "M")).toEqual({ size: "M", color: null });
  });

  it("reaches every piece in stock from any starting point", () => {
    const starts = crossed.map(({ size, color }) => ({ size, color }));
    for (const start of starts) {
      for (const target of crossed.filter((x) => x.stock > 0)) {
        const bySize = pickOption(crossed, start, "size", target.size!);
        expect(pickOption(crossed, bySize, "color", target.color!)).toEqual({ size: target.size, color: target.color });
      }
    }
  });

  it("leaves products with one colour, or none, as they were", () => {
    const sizesOnly = [v("S", null, 1), v("M", null, 3)];
    expect(pickOption(sizesOnly, { size: "S", color: null }, "size", "M")).toEqual({ size: "M", color: null });
  });

  it("doesn't touch the other choice when nothing with the picked value is in stock", () => {
    expect(pickOption(crossed, { size: "S", color: "Red" }, "size", "L")).toEqual({ size: "L", color: "Red" });
  });
});
