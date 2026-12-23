/**
 * Money arriving for an order (markOrderPaid), and cancelling it afterwards:
 * stock must only ever go down for a piece that was taken, and only come back
 * for one that was.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  stock: 0,
  movements: [] as Array<{ variantId: string; delta: number }>,
  paidWriteFails: false,
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { getStockTakenByOrder } from "./inventory";
import { markOrderPaid } from "./orders";

function answer(q: FakeQuery) {
  if (q.op === "execute") return [{ existed: true }];
  if (q.table === "order_items") return [{ variantId: "v1", quantity: 2 }];
  if (q.table === "product_variants") {
    if (q.op === "update") h.stock = q.set!.stock as number;
    return [{ stock: h.stock }];
  }
  if (q.table === "inventory_movements") {
    if (q.op === "insert") h.movements.push(q.values as (typeof h.movements)[number]);
    return h.movements;
  }
  if (q.op === "select") return [{ orderNumber: "AARNA-1", ...h.row }];
  return h.paidWriteFails ? [] : [{ id: "o1", invoiceNumber: "AL/26-27/00300" }];
}

const HELD = { paymentStatus: "pending", fulfillmentStatus: "pending", stockReserved: true };
const RELEASED = { ...HELD, paymentStatus: "failed" };

beforeEach(() => {
  h.fake = createFakeDb(answer);
  h.stock = 5;
  h.movements = [];
  h.paidWriteFails = false;
});

describe("markOrderPaid", () => {
  it.each([
    ["paid in time: its pieces are already set aside", HELD, 5, 5, 0, false],
    ["paid after its hold ended: takes them again", RELEASED, 5, 3, 0, false],
    ["paid after its hold ended, one already sold: takes the one there is and says so", RELEASED, 1, 0, 1, false],
    ["paid after an admin cancelled it", { ...RELEASED, fulfillmentStatus: "cancelled" }, 5, 3, 0, true],
    ["an order older than holds", { ...HELD, stockReserved: false }, 5, 3, 0, false],
  ])("%s", async (_, row, stockBefore, stockAfter, missingPieces, wasCancelled) => {
    h.row = row;
    h.stock = stockBefore;
    expect(await markOrderPaid("o1", "pay_1")).toEqual({
      won: true,
      invoiceNumber: "AL/26-27/00300",
      missingPieces,
      wasCancelled,
    });
    expect(h.stock).toBe(stockAfter);
    expect(h.fake.queries.find((q) => q.table === "orders" && q.op === "select")!.forUpdate).toBe(true);
  });

  it("paid and the stock are one change, with the invoice number drawn last", async () => {
    h.row = RELEASED;
    await markOrderPaid("o1", "pay_1");
    const writes = h.fake.queries.filter((q) => q.op !== "select" && q.table);
    expect(writes.map((q) => q.table)).toEqual(["product_variants", "inventory_movements", "orders"]);
    expect(new Set(writes.map((q) => q.tx)).size).toBe(1);

    h.paidWriteFails = true;
    await expect(markOrderPaid("o1", "pay_1")).rejects.toThrow("AARNA-1");
    expect(h.fake.transactions.at(-1)).toBe("rolled back");
  });

  it.each(["paid", "refunded", "partially_refunded", "cod_pending"])(
    "a repeated message changes nothing on an order that is %s",
    async (paymentStatus) => {
      h.row = { ...HELD, paymentStatus, fulfillmentStatus: "processing" };
      expect(await markOrderPaid("o1", "pay_1")).toEqual({ won: false, invoiceNumber: null });
      expect(h.fake.queries.some((q) => q.op === "update")).toBe(false);
    },
  );
});

describe("getStockTakenByOrder", () => {
  const taken = (...deltas: number[]) => {
    h.movements = deltas.map((delta) => ({ variantId: "v1", delta }));
    return h.fake.db.transaction((tx) => getStockTakenByOrder("AARNA-1", tx as never));
  };

  it("counts what really left the shelf and hasn't come back", async () => {
    expect(await taken(-2)).toEqual([{ variantId: "v1", quantity: 2 }]);
    expect(await taken(-2, 2, -1)).toEqual([{ variantId: "v1", quantity: 1 }]); // released, then short of one
    expect(await taken(-2, 2)).toEqual([]); // released
    expect(await taken()).toEqual([]);
    expect(h.fake.queries.at(-1)!.where).toContain(`"reference_id" = 'AARNA-1'`);
  });
});
