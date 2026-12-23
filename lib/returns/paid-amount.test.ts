import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", async () => ({ db: {}, schema: await import("@/lib/db/schema") }));

import { calculateOrderGst } from "@/lib/invoice/generate";
import { inShareOrder, paidPerItem } from "./paid-amount";

const item = (id: string, price: number, quantity = 1) => ({
  id,
  unitPriceSnapshot: price,
  quantity,
  lineTotal: price * quantity,
});

describe("paidPerItem", () => {
  it("is the item's own price when the order had no coupon", async () => {
    const paid = await paidPerItem([{ discount: 0, items: [item("a", 249900, 2)] }]);
    expect(paid.get("a")).toBe(499800);
  });

  it("takes the item's share of the coupon off", async () => {
    const paid = await paidPerItem([
      { discount: 40000, items: [item("a", 100000), item("b", 300000)] },
    ]);
    expect(Object.fromEntries(paid)).toEqual({ a: 90000, b: 270000 });
  });

  it("adds up to exactly what was paid, whatever the rounding", async () => {
    const items = [item("a", 99900), item("b", 99900), item("c", 99900)];
    const paid = await paidPerItem([{ discount: 10000, items }]);
    expect([...paid.values()].reduce((a, b) => a + b)).toBe(299700 - 10000);
  });

  it("gives an item the same amount whatever order the database returns them in", async () => {
    const items = [item("a", 99900), item("b", 99900), item("c", 99900)];
    const one = await paidPerItem([{ discount: 10000, items }]);
    const other = await paidPerItem([{ discount: 10000, items: [...items].reverse() }]);
    expect(Object.fromEntries(other)).toEqual(Object.fromEntries(one));
  });

  it("agrees with the split the invoice and credit note use", async () => {
    const items = [item("b", 249900), item("a", 129900, 2)];
    const paid = await paidPerItem([{ discount: 51000, items }]);
    const sorted = inShareOrder(items);
    const { lines } = calculateOrderGst(
      sorted.map((i) => ({ ...i, unitPrice: i.unitPriceSnapshot })),
      51000,
      true,
    );
    expect(sorted.map((i) => paid.get(i.id))).toEqual(lines.map((l) => l.discountedLineTotal));
  });
});
