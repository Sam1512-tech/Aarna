import { describe, expect, it } from "vitest";
import { formatPieces } from "./pieces";

describe("formatPieces", () => {
  it("says 'piece' for exactly one", () => {
    expect(formatPieces(1)).toBe("1 piece");
  });
  it("says 'pieces' for zero and for many", () => {
    expect(formatPieces(0)).toBe("0 pieces");
    expect(formatPieces(2)).toBe("2 pieces");
    expect(formatPieces(27)).toBe("27 pieces");
  });
});
