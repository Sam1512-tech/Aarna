import { describe, expect, it } from "vitest";
import { moveInOrder, parseSortOrder } from "./sort-order";

describe("moveInOrder", () => {
  it("numbers the whole list in its new order, whatever the numbers were", () => {
    expect(moveInOrder(["a", "b", "c"], 2, 1)).toEqual([
      { id: "a", sortOrder: 0 },
      { id: "c", sortOrder: 1 },
      { id: "b", sortOrder: 2 },
    ]);
    expect(moveInOrder(["a", "b", "c"], 0, 1).map((i) => i.id)).toEqual(["b", "a", "c"]);
  });
});

describe("parseSortOrder", () => {
  it("keeps 0 apart from blank", () => {
    expect(parseSortOrder("0")).toBe(0);
    expect(parseSortOrder("-2")).toBe(-2);
    expect(parseSortOrder("")).toBeUndefined();
    expect(parseSortOrder("-")).toBeUndefined();
  });
});
