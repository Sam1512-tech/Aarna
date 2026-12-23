/** Money arriving for an order (markOrderPaid): what it decides from the locked row. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { markOrderPaid } from "./orders";

function answer(q: FakeQuery) {
  if (q.op === "execute") return [{ existed: true }];
  if (q.op === "select") return [h.row];
  return [{ id: "o1", invoiceNumber: "AL/26-27/00300" }];
}

beforeEach(() => {
  h.fake = createFakeDb(answer);
});

describe("markOrderPaid", () => {
  it.each([
    ["paid in time", { paymentStatus: "pending", fulfillmentStatus: "pending", stockReserved: true }, false, false],
    ["paid after its hold ended", { paymentStatus: "failed", fulfillmentStatus: "pending", stockReserved: true }, true, false],
    ["paid after an admin cancelled it", { paymentStatus: "failed", fulfillmentStatus: "cancelled", stockReserved: true }, true, true],
  ])("%s", async (_, row, needsStockDecrement, wasCancelled) => {
    h.row = row;
    expect(await markOrderPaid("o1", "pay_1")).toEqual({
      won: true,
      invoiceNumber: "AL/26-27/00300",
      needsStockDecrement,
      wasCancelled,
    });
    expect(h.fake.queries.find((q) => q.op === "select")!.forUpdate).toBe(true);
  });

  it.each(["paid", "refunded", "partially_refunded", "cod_pending"])(
    "a repeated message changes nothing on an order that is %s",
    async (paymentStatus) => {
      h.row = { paymentStatus, fulfillmentStatus: "processing", stockReserved: true };
      expect(await markOrderPaid("o1", "pay_1")).toMatchObject({ won: false });
      expect(h.fake.queries.some((q) => q.op === "update")).toBe(false);
    },
  );
});
