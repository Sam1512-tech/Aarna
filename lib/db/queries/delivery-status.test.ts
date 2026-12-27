/**
 * Courier updates (`applyDelhiveryStatus`, `syncInFlightShipmentStatuses`).
 *
 * Runs the REAL functions with the database, Delhivery and the messages faked.
 * Delhivery sends the same scan more than once and sometimes out of order, and
 * the webhook and the 5-minute sync can report the same one together. The rows
 * live in `h.orders`. Two updates at the same moment can't be played here: for
 * that, what's asserted is that the order is read with a lock and written in the
 * same transaction.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
  orders: [] as Record<string, unknown>[],
  /** How often a coupon was counted as used. */
  couponUses: 0,
  trackShipment: vi.fn(async (_awb: string) => ({
    ShipmentData: [{ Shipment: { Status: { Status: "Delivered", StatusType: "DL" } } }],
  })),
  notifyWhatsApp: vi.fn(async (_message: unknown) => {}),
  notifyIfFourthOrder: vi.fn(async (_orderId: string) => {}),
  alertAdmin: vi.fn(async (_alert: { event: string; detail: string }) => {}),
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("next/server", () => ({ after: (run: () => unknown) => run() }));
vi.mock("@/lib/delhivery", async (orig) => ({
  ...(await orig<typeof import("@/lib/delhivery")>()),
  trackShipment: h.trackShipment,
}));
vi.mock("@/lib/razorpay", () => ({}));
vi.mock("@/lib/whatsapp/notify", () => ({ notifyWhatsApp: h.notifyWhatsApp, firstNameFromAddress: () => "Asha" }));
vi.mock("@/lib/loyalty/notify", () => ({ notifyIfFourthOrder: h.notifyIfFourthOrder }));
vi.mock("@/lib/security/alert-admin", () => ({ alertAdminSuspiciousActivity: h.alertAdmin }));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { applyDelhiveryStatus, syncInFlightShipmentStatuses } from "./orders";

const ORDER = {
  id: "o1",
  orderNumber: "AARNA-1",
  awbNumber: "WB1",
  paymentMethod: "prepaid",
  paymentStatus: "paid",
  fulfillmentStatus: "shipped",
  deliveredAt: null,
  couponCode: null,
  total: 214800,
  shippingAddress: { fullName: "Asha Rao" },
};
const COD = { paymentMethod: "cod", paymentStatus: "cod_pending" };

function answer(q: FakeQuery) {
  if (q.table === "coupons" && q.op === "update") {
    h.couponUses += 1;
    return [{ id: "c1" }];
  }
  if (q.table !== "orders") return [];
  const id = /"orders"\."id" = '([^']*)'/.exec(q.where)?.[1];
  const awb = /"orders"\."awb_number" = '([^']*)'/.exec(q.where)?.[1];
  // Only the cash UPDATE is guarded by it alone; the sweep has it in an "or".
  const payment =
    q.op === "update" ? /"orders"\."payment_status" = '([^']*)'/.exec(q.where)?.[1] : undefined;
  const matching = h.orders.filter(
    (o) =>
      (!id || o.id === id) && (!awb || o.awbNumber === awb) && (!payment || o.paymentStatus === payment),
  );
  if (q.op === "update") {
    for (const o of matching) {
      for (const [column, value] of Object.entries(q.set!)) {
        // The only SQL written here is `coalesce(delivered_at, now())`.
        o[column] = column === "deliveredAt" ? (o[column] ?? new Date()) : value;
      }
    }
  }
  return matching.map((o) => ({ ...o }));
}

function given(...orders: Record<string, unknown>[]) {
  h.fake = createFakeDb(answer);
  h.orders = orders.map((over) => ({ ...ORDER, ...over }));
  h.couponUses = 0;
}
const delivered = () => applyDelhiveryStatus("WB1", "Delivered", "DL");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("applyDelhiveryStatus", () => {
  it("announces a delivery and counts its cash once, however often it is reported", async () => {
    given(COD);
    expect(await delivered()).toMatchObject({ applied: true, newlyDelivered: true, orderNumber: "AARNA-1" });
    const { deliveredAt } = h.orders[0];
    expect(await delivered()).toMatchObject({ applied: true, newlyDelivered: false });

    expect(h.orders[0]).toMatchObject({ fulfillmentStatus: "delivered", paymentStatus: "paid", deliveredAt });
    expect(h.notifyWhatsApp).toHaveBeenCalledTimes(1);
    expect(h.notifyIfFourthOrder).toHaveBeenCalledTimes(1);
  });

  it("locks the order before deciding, and writes in the same transaction", async () => {
    given(COD);
    await delivered();
    const onOrders = h.fake.queries.filter((q) => q.table === "orders");
    // Always in the same order, so two updates can't each hold a row the other needs.
    expect(onOrders[0]).toMatchObject({ op: "select", forUpdate: true, orderBy: ['"orders"."id"'], tx: 0 });
    expect(onOrders.every((q) => q.tx === 0)).toBe(true);
  });

  it("ignores an older scan that arrives after the delivery", async () => {
    given({ fulfillmentStatus: "delivered" });
    expect(await applyDelhiveryStatus("WB1", "Dispatched", "UD")).toMatchObject({ matched: true, applied: false });
    expect(h.orders[0].fulfillmentStatus).toBe("delivered");
    expect(h.fake.queries.some((q) => q.op === "update")).toBe(false);
  });

  it("only counts cash that was still to be collected", async () => {
    given({ ...COD, paymentStatus: "refunded" });
    await delivered();
    expect(h.orders[0].paymentStatus).toBe("refunded");
    expect(h.notifyIfFourthOrder).not.toHaveBeenCalled();
  });

  it("marks the cash when the update comes after an admin set it to delivered, without a second message", async () => {
    given({ ...COD, fulfillmentStatus: "delivered", deliveredAt: new Date("2026-12-20") });
    expect(await delivered()).toMatchObject({ applied: true, newlyDelivered: false });
    await delivered();

    expect(h.orders[0]).toMatchObject({ paymentStatus: "paid", deliveredAt: new Date("2026-12-20") });
    expect(h.notifyIfFourthOrder).toHaveBeenCalledTimes(1);
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });

  it("counts an order paid before delivery when it arrives, once", async () => {
    given({ ...COD, paymentStatus: "paid", couponCode: "AARNA" });
    await applyDelhiveryStatus("WB1", "Dispatched", "UD");
    expect(h.notifyIfFourthOrder).not.toHaveBeenCalled();
    expect(h.couponUses).toBe(0);
    await delivered();
    await delivered();
    expect(h.couponUses).toBe(1);
    expect(h.orders[0]).toMatchObject({ fulfillmentStatus: "delivered", paymentStatus: "paid" });
    expect(h.notifyIfFourthOrder).toHaveBeenCalledTimes(1);
  });

  it("doesn't count a prepaid order again on delivery", async () => {
    given({});
    await delivered();
    expect(h.notifyIfFourthOrder).not.toHaveBeenCalled();
  });

  it("moves both orders if an old mistake left one AWB on two", async () => {
    given({ fulfillmentStatus: "delivered" }, { id: "o2", orderNumber: "AARNA-2", ...COD });
    await delivered();
    expect(h.orders[1]).toMatchObject({ fulfillmentStatus: "delivered", paymentStatus: "paid" });
    expect(h.notifyWhatsApp).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the money still has to be refunded", {}, "₹2,148 was paid and still has to be refunded in Razorpay."],
    ["there is nothing to refund", COD, "nothing to refund"],
  ])("tells the admins once when a parcel comes back, and that %s", async (_name, over, text) => {
    given(over);
    await applyDelhiveryStatus("WB1", "RTO", "RT");
    await applyDelhiveryStatus("WB1", "RTO", "RT");
    expect(h.orders[0].fulfillmentStatus).toBe("returned");
    expect(h.alertAdmin).toHaveBeenCalledTimes(1);
    expect(h.alertAdmin.mock.calls[0][0].detail).toContain(text);
  });

  it("says when no order has the AWB", async () => {
    given({ awbNumber: "OTHER" });
    expect(await delivered()).toEqual({ matched: false, applied: false, newlyDelivered: false });
  });
});

describe("syncInFlightShipmentStatuses", () => {
  it("only asks Delhivery about real waybills", async () => {
    given({});
    await syncInFlightShipmentStatuses();
    const { where } = h.fake.queries[0];
    expect(where).toContain(`"orders"."awb_number" not like 'MANUAL:%'`);
    expect(where).toContain(`"orders"."awb_number" <> 'PENDING'`);
    expect(h.trackShipment.mock.calls).toEqual([["WB1"]]);
    expect(h.orders[0].fulfillmentStatus).toBe("delivered");
  });

  it("also asks about delivered orders whose cash is still due, and only those", async () => {
    given({ ...COD, fulfillmentStatus: "delivered" });
    await syncInFlightShipmentStatuses();
    expect(h.fake.queries[0].where).toContain(
      `("orders"."fulfillment_status" in ('shipped', 'out_for_delivery') or ("orders"."fulfillment_status" = 'delivered' and "orders"."payment_status" = 'cod_pending' and "orders"."delivered_at" > now() - interval '30 days'))`,
    );
    expect(h.orders[0].paymentStatus).toBe("paid");
  });
});
