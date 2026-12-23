/**
 * What the admin's order buttons do to an order, its stock and Delhivery.
 *
 * Runs the REAL actions and the REAL stock code, with everything outside them
 * faked. One order lives in `h.order`; a conditional UPDATE only changes it when
 * the WHERE the code wrote still fits it, so a missing condition shows. Two calls
 * at the same moment can't be played here: for those, what's asserted is that the
 * order is read with a lock and written in the same transaction.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { actionErrorMessage } from "@/lib/action-error";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
  order: null as Record<string, unknown> | null,
  /** The order that already has the AWB being attached. */
  otherOrder: null as string | null,
  stock: 5,
  /** Makes the writes it picks fail the way a database timeout does. */
  fails: (_q: FakeQuery): boolean => false,
  createShipment: vi.fn(async (_input: unknown) => ({ waybill: "WB1" })),
  alertAdmin: vi.fn(async (_input: { event: string; detail: string }) => {}),
  sendEmail: vi.fn(async (_input: unknown) => {}),
  logAdminAction: vi.fn(async (..._args: unknown[]) => {}),
  printBatch: vi.fn(async (_invoices: unknown[]) => Buffer.from("pdf")),
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: async () => ({ id: "admin-1" }) }));
vi.mock("@/lib/audit/log-admin-action", () => ({ logAdminAction: h.logAdminAction }));
vi.mock("@/lib/security/alert-admin", () => ({ alertAdminSuspiciousActivity: h.alertAdmin }));
vi.mock("@/lib/resend", () => ({ sendEmail: h.sendEmail }));
vi.mock("@/lib/loyalty/notify", () => ({ notifyIfFourthOrder: vi.fn() }));
vi.mock("@/lib/db/queries/loyalty", () => ({}));
vi.mock("@/lib/db/queries/credit-notes", () => ({}));
vi.mock("@/lib/whatsapp/notify", () => ({}));
vi.mock("@/lib/razorpay", () => ({}));
vi.mock("@/lib/invoice/generate", async (orig) => ({
  ...(await orig<typeof import("@/lib/invoice/generate")>()),
  generateInvoicePdf: async () => Buffer.from("pdf"),
  generateInvoicePdfBatch: h.printBatch,
}));
vi.mock("@/lib/delhivery", () => ({
  fetchWaybill: async () => "WB1",
  createShipment: h.createShipment,
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { releaseOrderHold } from "@/lib/db/queries/orders";
import { updateOrderFulfillmentStatus } from "./orders";

/** A paid order for 2 pieces, ready to ship; 5 more are on sale. */
const PAID = {
  id: "o1",
  orderNumber: "AARNA-1",
  email: "customer@example.com",
  paymentMethod: "prepaid",
  paymentStatus: "paid",
  fulfillmentStatus: "processing",
  stockReserved: true,
  awbNumber: null,
  deliveredAt: null,
  createdAt: new Date("2026-12-01T06:00:00Z"),
  placedAt: new Date("2026-12-01T06:05:00Z"),
  invoiceNumber: "AL/26-27/00001",
  total: 214800,
  subtotal: 214800,
  shippingFee: 0,
  codFee: 0,
  discount: 0,
  shippingAddress: {
    fullName: "Test Customer",
    phone: "9999999999",
    line1: "12 MG Road",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560001",
  },
};
const COD = { paymentMethod: "cod", paymentStatus: "cod_pending" };
const UNPAID = { paymentStatus: "pending", fulfillmentStatus: "pending" };
const LINE = { orderId: "o1", variantId: "v1", quantity: 2, weightGrams: null, unitPriceSnapshot: 107400, lineTotal: 214800 };

/** Whether the order still fits the WHERE an UPDATE was written with. */
function fits(where: string): boolean {
  const o = h.order!;
  const now: Record<string, unknown> = {
    id: o.id,
    awb_number: o.awbNumber,
    payment_status: o.paymentStatus,
    fulfillment_status: o.fulfillmentStatus,
  };
  const equals = [...where.matchAll(/"orders"\."(\w+)" = '([^']*)'/g)];
  const oneOf = [...where.matchAll(/"orders"\."(\w+)" in \(([^)]*)\)/g)];
  const empty = [...where.matchAll(/"orders"\."(\w+)" is null/g)];
  return (
    equals.every(([, column, value]) => now[column] === value) &&
    oneOf.every(([, column, list]) => list.includes(`'${now[column]}'`)) &&
    empty.every(([, column]) => now[column] === null)
  );
}

function answer(q: FakeQuery) {
  if (q.op === "update" && h.fails(q)) throw new Error("canceling statement due to statement timeout");
  if (q.table === "order_items") return [LINE];
  if (q.table === "product_variants") {
    if (q.op === "update") h.stock = q.set!.stock as number;
    return [{ stock: h.stock }];
  }
  if (q.table !== "orders" || !h.order) return [];
  if (q.op === "select") {
    if (!q.where.includes(`"awb_number" =`)) return [{ ...h.order }];
    return h.otherOrder ? [{ orderNumber: h.otherOrder }] : [];
  }
  if (!fits(q.where)) return [];
  for (const [column, value] of Object.entries(q.set!)) {
    // The only SQL written here is `coalesce(delivered_at, now())`.
    h.order[column] = column === "deliveredAt" ? (h.order[column] ?? new Date()) : value;
  }
  return [{ ...h.order }];
}

function given(over: Record<string, unknown>) {
  h.fake = createFakeDb(answer);
  h.order = { ...PAID, ...over };
  h.stock = 5;
}

/** The message the admin would see: errors masked in production come back as "MASKED". */
const refusal = (action: Promise<unknown>) =>
  action.then(
    () => "no error",
    (err) => actionErrorMessage(err, "MASKED"),
  );

/** The order was locked before it was looked at, and everything happened in that one transaction. */
function expectOneLockedTransaction() {
  expect(h.fake.transactions).toHaveLength(1);
  expect(h.fake.queries.every((q) => q.tx === 0)).toBe(true);
  expect(h.fake.queries.find((q) => q.op === "select" && q.table === "orders")?.forUpdate).toBe(true);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.otherOrder = null;
  h.fails = () => false;
});

describe("cancelling an order", () => {
  it.each([
    ["paid online", {}],
    ["Cash on Delivery", COD],
  ])("puts the pieces of a %s order back once, however often it is cancelled", async (_name, over) => {
    given(over);
    await updateOrderFulfillmentStatus("o1", "cancelled");
    expectOneLockedTransaction();
    await updateOrderFulfillmentStatus("o1", "cancelled");
    expect(h.stock).toBe(7);
    expect(h.order!.fulfillmentStatus).toBe("cancelled");
    expect(h.logAdminAction).toHaveBeenCalledTimes(1);
  });

  it("gives up an unpaid order's hold, so nothing can restock it a second time", async () => {
    given(UNPAID);
    const updated = await updateOrderFulfillmentStatus("o1", "cancelled");
    expectOneLockedTransaction();
    // "failed" is what tells markOrderPaid to take the pieces again on a late payment.
    expect(updated).toMatchObject({ fulfillmentStatus: "cancelled", paymentStatus: "failed" });
    expect(await releaseOrderHold("o1")).toBe(false); // the expired-hold sweep
    expect(h.stock).toBe(7);
  });

  it.each([
    ["the hold was already given up", { paymentStatus: "failed", fulfillmentStatus: "pending" }],
    ["nothing was held for a paid order", { stockReserved: false }],
    ["nothing was held for an unpaid order", { ...UNPAID, stockReserved: false }],
  ])("leaves stock alone when %s", async (_name, over) => {
    given(over);
    await updateOrderFulfillmentStatus("o1", "cancelled");
    expect(h.stock).toBe(5);
  });

  it.each([
    ["the stock", "product_variants", {}],
    ["the status", "orders", {}],
    ["the status of an unpaid order", "orders", UNPAID],
  ])("changes nothing when %s can't be saved", async (_name, table, over) => {
    given(over);
    h.fails = (q) => q.table === table && !("paymentStatus" in q.set!);
    await expect(updateOrderFulfillmentStatus("o1", "cancelled")).rejects.toThrow();
    expect(h.fake.transactions).toEqual(["rolled back"]);
    expectOneLockedTransaction();
    expect(h.logAdminAction).not.toHaveBeenCalled();
  });
});

describe("other status changes", () => {
  it("don't touch stock, and set the delivery date once", async () => {
    given({ fulfillmentStatus: "shipped", awbNumber: "WB1" });
    await updateOrderFulfillmentStatus("o1", "delivered");
    const { deliveredAt } = h.order!;
    expect(deliveredAt).toBeInstanceOf(Date);
    await updateOrderFulfillmentStatus("o1", "delivered");
    expect(h.order!.deliveredAt).toBe(deliveredAt);
    expect(h.stock).toBe(5);
  });

  it("are refused when the order can't make that move", async () => {
    given({ fulfillmentStatus: "delivered" });
    expect(await refusal(updateOrderFulfillmentStatus("o1", "cancelled"))).toContain("delivered");
    expect(h.order!.fulfillmentStatus).toBe("delivered");
    h.order = null;
    expect(await refusal(updateOrderFulfillmentStatus("o1", "cancelled"))).toBe("Order not found");
  });
});
