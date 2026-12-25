/**
 * Giving up an unpaid order (lib/db/queries/orders.ts): its pieces go back on
 * sale once, and only together with the change of status.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const h = vi.hoisted(() => ({
  stillPending: true,
  stockReserved: true,
  stockWriteFails: new Set<string>(),
  expired: [] as Array<{ id: string; orderNumber: string }>,
  stock: 0,
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { applyStockMovement } from "./inventory";
import { getUnpaidOnlineOrders, releaseExpiredCheckoutHolds, releaseOrderHold } from "./orders";

let current = "";
function answer(q: FakeQuery) {
  if (q.op === "update" && q.table === "orders") {
    current = q.where.match(/"id" = '([^']+)'/)?.[1] ?? "";
    return h.stillPending
      ? [{ id: current, orderNumber: `N-${current}`, stockReserved: h.stockReserved }]
      : [];
  }
  if (q.op === "select" && q.table === "orders") return h.expired;
  if (q.op === "select" && q.table === "order_items") return [{ variantId: "v1", quantity: 2 }];
  if (q.op === "select" && q.table === "product_variants") return [{ stock: h.stock }];
  if (q.op === "update" && q.table === "product_variants" && h.stockWriteFails.has(current)) {
    throw new Error("connection dropped");
  }
  return [];
}
const stockWrites = () => h.fake.queries.filter((q) => q.op === "update" && q.table === "product_variants");

beforeEach(() => {
  h.stillPending = true;
  h.stockReserved = true;
  h.stockWriteFails = new Set();
  h.expired = [];
  h.stock = 0;
  h.fake = createFakeDb(answer);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("releaseOrderHold", () => {
  it("fails the order and restocks it in the same transaction", async () => {
    expect(await releaseOrderHold("o1")).toBe(true);
    const status = h.fake.queries.find((q) => q.op === "update" && q.table === "orders")!;
    expect(status.where).toContain(`"payment_status" = 'pending'`);
    expect(status.set).toMatchObject({ paymentStatus: "failed" });
    expect(stockWrites()[0].set).toEqual({ stock: 2 });
    expect(stockWrites()[0].tx).toBe(status.tx);
    expect(h.fake.transactions).toEqual(["committed"]);
  });

  it("does nothing to an order that was paid, or already given up", async () => {
    h.stillPending = false;
    expect(await releaseOrderHold("o1")).toBe(false);
    expect(stockWrites()).toEqual([]);
  });

  it("doesn't invent stock for an old order that never reserved any", async () => {
    h.stockReserved = false;
    expect(await releaseOrderHold("o1")).toBe(true);
    expect(stockWrites()).toEqual([]);
  });

  it("if the restock fails, the status is rolled back with it", async () => {
    h.stockWriteFails.add("o1");
    await expect(releaseOrderHold("o1")).rejects.toThrow("connection dropped");
    expect(h.fake.transactions).toEqual(["rolled back"]);
  });
});

describe("releaseExpiredCheckoutHolds", () => {
  it("one order that can't be released doesn't stop the others", async () => {
    h.expired = [
      { id: "o1", orderNumber: "N-o1" },
      { id: "o2", orderNumber: "N-o2" },
    ];
    h.stockWriteFails.add("o1");
    expect(await releaseExpiredCheckoutHolds()).toBe(1);
    expect(h.fake.transactions).toEqual(["rolled back", "committed"]);
  });
});

describe("getUnpaidOnlineOrders", () => {
  it("one customer's open checkouts, and those given up within the hour", async () => {
    await getUnpaidOnlineOrders("cust-1");
    const { where } = h.fake.queries[0];
    expect(where).toMatch(
      /"customer_id" = 'cust-1' and \(.*"payment_status" = 'pending' or \(.*"payment_status" = 'failed' and .*"created_at" > /,
    );
    const since = new Date(where.match(/"created_at" > '?([^')]+)/)![1]).getTime();
    expect(Math.abs(Date.now() - since - 60 * 60 * 1000)).toBeLessThan(5000);
  });
});

describe("applyStockMovement", () => {
  it("says how many pieces weren't there to take", async () => {
    h.stock = 1;
    expect(await applyStockMovement([{ variantId: "v1", quantity: 3 }], -1, "sale", "N", h.fake.db as never)).toEqual({ missing: 2 });
    h.stock = 5;
    expect(await applyStockMovement([{ variantId: "v1", quantity: 3 }], -1, "sale", "N", h.fake.db as never)).toEqual({ missing: 0 });
  });
});
