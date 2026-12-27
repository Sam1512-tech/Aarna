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
  /** The stock log: what this order took (-) and gave back (+) so far. */
  movements: [] as Array<{ variantId: string; delta: number }>,
  /** How often the order's coupon was counted as used. */
  couponUses: 0,
  /** The coupon has no uses left, so one more can't be counted. */
  couponUsedUp: false,
  /** How many paid orders this customer has made with the coupon; it allows 1. */
  couponOrders: 1,
  /** Makes reading the coupon fail. */
  couponUnreadable: false,
  /** Makes the writes it picks fail the way a database timeout does. */
  fails: (_q: FakeQuery): boolean => false,
  createShipment: vi.fn(async (_input: unknown) => ({ waybill: "WB1" })),
  alertAdmin: vi.fn(async (_input: { event: string; detail: string }) => {}),
  sendEmail: vi.fn(async (_input: unknown) => {}),
  notifyWhatsApp: vi.fn(async (_message: unknown) => {}),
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
vi.mock("next/server", () => ({ after: vi.fn((run: () => unknown) => run()) }));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: async () => ({ id: "admin-1" }) }));
vi.mock("@/lib/audit/log-admin-action", () => ({ logAdminAction: h.logAdminAction }));
vi.mock("@/lib/security/alert-admin", () => ({ alertAdminSuspiciousActivity: h.alertAdmin }));
vi.mock("@/lib/resend", () => ({ sendEmail: h.sendEmail }));
vi.mock("@/lib/loyalty/notify", () => ({ notifyIfFourthOrder: vi.fn() }));
vi.mock("@/lib/db/queries/loyalty", () => ({}));
vi.mock("@/lib/db/queries/credit-notes", () => ({}));
vi.mock("@/lib/whatsapp/notify", () => ({ notifyWhatsApp: h.notifyWhatsApp, firstNameFromAddress: () => "Test" }));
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

import { after } from "next/server";
import { createFakeDb } from "@/lib/test-utils/fake-db";
import { releaseOrderHold } from "@/lib/db/queries/orders";
import { notifyIfFourthOrder } from "@/lib/loyalty/notify";
import { UnclearBookingError } from "@/lib/delhivery/unclear-booking";
import {
  attachAwbNumber,
  clearShipmentClaim,
  createDelhiveryShipment,
  markCodCollected,
  markOrderShippedManually,
  regenerateInvoicePdfBatch,
  resendOrderConfirmationEmail,
  undoCodCollected,
  updateOrderFulfillmentStatus,
} from "./orders";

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
  if (q.table === "inventory_movements") {
    if (q.op === "insert") h.movements.push(q.values as (typeof h.movements)[number]);
    return [...h.movements];
  }
  if (q.table === "coupons") {
    if (q.op === "select") {
      if (h.couponUnreadable) throw new Error("canceling statement due to statement timeout");
      return [{ perCustomerLimit: 1 }];
    }
    if (h.couponUsedUp) return [];
    h.couponUses += 1;
    return [{ id: "c1" }];
  }
  if (q.table !== "orders" || !h.order) return [];
  if (q.op === "select") {
    if (q.where.includes(`"coupon_code" =`)) return [{ count: h.couponOrders }];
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
  h.couponUses = 0;
  // Two pieces taken at checkout, and put back if its hold ended.
  const deltas = !h.order.stockReserved ? [] : h.order.paymentStatus === "failed" ? [-2, 2] : [-2];
  h.movements = deltas.map((delta) => ({ variantId: "v1", delta }));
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
  h.couponUsedUp = false;
  h.couponOrders = 1;
  h.couponUnreadable = false;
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

  it("puts back only the piece it really had, when a late payment had found the other one sold", async () => {
    given({});
    h.movements = [-2, 2, -1].map((delta) => ({ variantId: "v1", delta }));
    await updateOrderFulfillmentStatus("o1", "cancelled");
    expect(h.stock).toBe(6);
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

describe("telling the customer their order has arrived", () => {
  const SENT = { fulfillmentStatus: "shipped", phone: "9999999999", whatsappOptIn: true };
  const MANUAL = { ...SENT, awbNumber: "MANUAL:India Post · EK123" };

  it("is done once, after the change is saved, when it was sent another way", async () => {
    given(MANUAL);
    const saved: string[] = [];
    h.notifyWhatsApp.mockImplementationOnce(async () => void saved.push(...h.fake.transactions));
    await updateOrderFulfillmentStatus("o1", "delivered");
    await updateOrderFulfillmentStatus("o1", "delivered");
    expect(saved).toEqual(["committed"]);
    // Behind the response, so a slow WhatsApp service doesn't keep the admin waiting.
    expect(after).toHaveBeenCalledTimes(1);
    expect(h.notifyWhatsApp.mock.calls).toEqual([
      [{ orderId: "o1", phone: "9999999999", whatsappOptIn: true, templateKey: "delivered", bodyValues: ["Test", "AARNA-1"] }],
    ]);
  });

  it.each([
    ["with a courier's name in place of the AWB", { awbNumber: "porter" }],
    ["with another courier's number in place of the AWB", { awbNumber: "EK123456789IN" }],
    ["without any number", { awbNumber: null }],
    ["as Cash on Delivery, with the cash not in yet", { ...COD, awbNumber: "MANUAL:Porter" }],
  ])("is done for an order sent %s", async (_name, over) => {
    given({ ...SENT, ...over });
    await updateOrderFulfillmentStatus("o1", "delivered");
    expect(h.notifyWhatsApp).toHaveBeenCalledTimes(1);
  });

  it("isn't done for a parcel Delhivery carries, or for any other status", async () => {
    given({ ...SENT, awbNumber: "1234567890123" });
    await updateOrderFulfillmentStatus("o1", "delivered");
    given(MANUAL);
    await updateOrderFulfillmentStatus("o1", "out_for_delivery");
    given({ ...MANUAL, fulfillmentStatus: "processing", awbNumber: null });
    await updateOrderFulfillmentStatus("o1", "shipped");
    await updateOrderFulfillmentStatus("o1", "shipped");
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });
});

describe("the cash of a Cash on Delivery order", () => {
  const OUT = { ...COD, fulfillmentStatus: "out_for_delivery", awbNumber: "MANUAL:Porter", couponCode: "AARNA", customerId: "c1" };
  const yes = () => updateOrderFulfillmentStatus("o1", "delivered", { cashCollected: true });
  const notYet = () => updateOrderFulfillmentStatus("o1", "delivered", { cashCollected: false });
  const button = () => markCodCollected("o1");
  const cashLogs = () => h.logAdminAction.mock.calls.filter(([, action]) => action === "order.mark_cod_collected");

  function expectCounted(times: number) {
    expect(notifyIfFourthOrder).toHaveBeenCalledTimes(times);
    expect(h.couponUses).toBe(times);
    expect(cashLogs()).toHaveLength(times);
  }

  it("is saved together with the delivery when the admin says it was collected", async () => {
    given(OUT);
    const saved: string[] = [];
    vi.mocked(notifyIfFourthOrder).mockImplementationOnce(async () => void saved.push(...h.fake.transactions));
    expect(await yes()).toMatchObject({ fulfillmentStatus: "delivered", paymentStatus: "paid" });
    const writes = h.fake.queries.filter((q) => q.op === "update" && q.table === "orders");
    expect(writes).toHaveLength(1);
    expect(writes[0].tx).toBe(0);
    expect(h.fake.queries[0]).toMatchObject({ op: "select", table: "orders", forUpdate: true, tx: 0 });
    // The 4th-order check reads the order again, so it has to wait for the save.
    expect(saved).toEqual(["committed"]);
    expectCounted(1);
    // Both things the admin did are in the log.
    expect(h.logAdminAction.mock.calls.map(([, action]) => action)).toEqual([
      "order.fulfillment_status_update",
      "order.mark_cod_collected",
    ]);
    expect(h.alertAdmin).not.toHaveBeenCalled();
  });

  it("stays due when it wasn't collected yet, until the button is pressed", async () => {
    given(OUT);
    expect(await notYet()).toMatchObject({ fulfillmentStatus: "delivered", paymentStatus: "cod_pending" });
    expectCounted(0);
    await button();
    expect(h.order!.paymentStatus).toBe("paid");
    expectCounted(1);
  });

  it("is counted once, however often it's confirmed", async () => {
    given(OUT);
    await yes();
    await yes();
    expect(await refusal(button())).toContain("already confirmed");
    expectCounted(1);
  });

  it("isn't counted again when Delhivery's update got there first", async () => {
    given({ ...OUT, fulfillmentStatus: "delivered", paymentStatus: "paid" });
    expect(await yes()).toMatchObject({ paymentStatus: "paid" });
    expectCounted(0);
  });

  it("can still be confirmed from a page opened before another admin said not yet", async () => {
    given({ ...OUT, fulfillmentStatus: "delivered" });
    expect(await yes()).toMatchObject({ paymentStatus: "paid" });
    expectCounted(1);
  });

  it("isn't marked by any other status, or on an order that isn't Cash on Delivery or was called off", async () => {
    given({ ...OUT, fulfillmentStatus: "shipped" });
    await updateOrderFulfillmentStatus("o1", "out_for_delivery", { cashCollected: true });
    expect(h.order!.paymentStatus).toBe("cod_pending");

    given({ ...OUT, fulfillmentStatus: "cancelled" });
    expect(await refusal(yes())).toContain("cancelled");
    expect(await refusal(button())).toContain("Order is cancelled");
    expect(h.order!.paymentStatus).toBe("cod_pending");

    for (const paymentStatus of ["partially_refunded", "cod_pending"]) {
      given({ ...OUT, paymentMethod: "prepaid", paymentStatus });
      await yes();
      expect(h.order!.paymentStatus).toBe(paymentStatus);
      expect(await refusal(button())).toContain("isn't a Cash on Delivery order");
    }
    expectCounted(0);
  });

  it("changes nothing when it can't be saved", async () => {
    given(OUT);
    h.fails = (q) => q.table === "orders";
    await expect(yes()).rejects.toThrow();
    expect(h.fake.transactions).toEqual(["rolled back"]);
    expect(h.order).toMatchObject({ fulfillmentStatus: "out_for_delivery", paymentStatus: "cod_pending" });
    expectCounted(0);
  });

  it("is saved even when the coupon can't be read or counted", async () => {
    given(OUT);
    h.couponUnreadable = true;
    h.fails = (q) => q.table === "coupons";
    expect(await yes()).toMatchObject({ fulfillmentStatus: "delivered", paymentStatus: "paid" });
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it("tells the admins when it takes a coupon past one of its limits", async () => {
    given(OUT);
    h.couponUsedUp = true;
    h.couponOrders = 2;
    await yes();
    expect(h.alertAdmin.mock.calls.map(([{ event }]) => event)).toEqual([
      "Coupon redeemed past its usage limit",
      "Coupon redeemed past its per-customer limit",
    ]);
  });
});

describe("a Cash on Delivery order paid before delivery", () => {
  const WAITING = { ...COD, couponCode: "AARNA", customerId: "c1" };
  const counted = () => [vi.mocked(notifyIfFourthOrder).mock.calls.length, h.couponUses];

  it("is paid at once, and counted once, when it's delivered", async () => {
    given(WAITING);
    expect(await markCodCollected("o1")).toEqual({ awbNumber: null });
    expect(h.order).toMatchObject({ paymentStatus: "paid", fulfillmentStatus: "processing" });
    expectOneLockedTransaction();
    expect(counted()).toEqual([0, 0]);

    await markOrderShippedManually("o1", { carrier: "Porter" });
    expect(counted()).toEqual([0, 0]);
    await updateOrderFulfillmentStatus("o1", "delivered");
    expect(counted()).toEqual([1, 1]);
    await updateOrderFulfillmentStatus("o1", "delivered");
    expect(await refusal(markCodCollected("o1"))).toContain("already confirmed");
    expect(counted()).toEqual([1, 1]);
    // The cash was marked once, by the button, and the log says when.
    const marks = h.logAdminAction.mock.calls.filter(([, action]) => action === "order.mark_cod_collected");
    expect(marks.map(([, , , , details]) => details)).toEqual([{ orderNumber: "AARNA-1", beforeDelivery: true }]);
  });

  it("is booked as prepaid, so the courier doesn't ask for the cash again", async () => {
    given(WAITING);
    await createDelhiveryShipment("o1");
    expect(h.createShipment).toHaveBeenLastCalledWith(expect.objectContaining({ paymentMode: "COD", codAmount: 2148 }));

    given(WAITING);
    await markCodCollected("o1");
    await createDelhiveryShipment("o1");
    expect(h.createShipment).toHaveBeenLastCalledWith(
      expect.objectContaining({ paymentMode: "Prepaid", codAmount: undefined }),
    );
  });

  it("can't change while Delhivery is being booked, in either direction", async () => {
    given({ ...WAITING, awbNumber: "PENDING" });
    expect(await refusal(markCodCollected("o1"))).toContain("A shipment is being created");
    expect(h.order!.paymentStatus).toBe("cod_pending");
    given({ ...WAITING, awbNumber: "PENDING", paymentStatus: "paid" });
    expect(await refusal(undoCodCollected("o1"))).toContain("A shipment is being created");
    expect(h.order!.paymentStatus).toBe("paid");
  });

  it("tells a page opened before the parcel was booked which AWB it has now", async () => {
    given({ ...WAITING, fulfillmentStatus: "shipped", awbNumber: "1234567890123" });
    expect(await markCodCollected("o1")).toEqual({ awbNumber: "1234567890123" });
    expect(h.order!.paymentStatus).toBe("paid");
  });

  it("can still be marked on a delivered order that was left at PENDING", async () => {
    given({ ...WAITING, fulfillmentStatus: "delivered", awbNumber: "PENDING" });
    await markCodCollected("o1");
    expect(h.order!.paymentStatus).toBe("paid");
    expect(counted()).toEqual([1, 1]);
  });

  it.each([
    ["was marked by mistake", { fulfillmentStatus: "processing" }],
    ["was cancelled and the money sent back", { fulfillmentStatus: "cancelled" }],
    ["came back and the money was sent back", { fulfillmentStatus: "returned", awbNumber: "1234567890123" }],
  ])("can be set back to unpaid when it %s", async (_name, over) => {
    given({ ...WAITING, paymentStatus: "paid", ...over });
    await undoCodCollected("o1");
    expect(h.order).toMatchObject({ paymentStatus: "cod_pending", ...over });
    expectOneLockedTransaction();
    expect(counted()).toEqual([0, 0]);
    expect(h.logAdminAction).toHaveBeenCalledWith("admin-1", "order.undo_cod_collected", "order", "o1", { orderNumber: "AARNA-1" });
  });

  it.each([
    ["it was delivered", { fulfillmentStatus: "delivered" }, "stays paid"],
    ["Delhivery is carrying it", { fulfillmentStatus: "shipped", awbNumber: "1234567890123" }, "already carrying"],
    ["it isn't paid", { paymentStatus: "cod_pending" }, "isn't marked as paid"],
    ["it was paid online", { paymentMethod: "prepaid" }, "isn't a Cash on Delivery order"],
  ])("can't be set back when %s", async (_name, over, why) => {
    given({ ...WAITING, paymentStatus: "paid", ...over });
    const before = h.order!.paymentStatus;
    expect(await refusal(undoCodCollected("o1"))).toContain(why);
    expect(h.order!.paymentStatus).toBe(before);
    expect(h.logAdminAction).not.toHaveBeenCalled();
  });
});

describe("createDelhiveryShipment", () => {
  it("books once and saves the AWB", async () => {
    given({});
    await createDelhiveryShipment("o1");
    expect(h.order).toMatchObject({ awbNumber: "WB1", fulfillmentStatus: "shipped" });
    expect(await refusal(createDelhiveryShipment("o1"))).toContain("WB1");
    expect(h.createShipment).toHaveBeenCalledTimes(1);
    expect(h.alertAdmin).not.toHaveBeenCalled();
  });

  it.each([
    ["another click claimed it", { awbNumber: "PENDING" }],
    ["it was cancelled", { fulfillmentStatus: "cancelled" }],
    ["it was refunded", { paymentStatus: "refunded" }],
  ])("books nothing when %s just after the page was checked", async (_name, change) => {
    given({});
    h.fake = createFakeDb((q) => {
      const result = answer(q);
      if (q.op === "select") Object.assign(h.order!, change);
      return result;
    });
    expect(await refusal(createDelhiveryShipment("o1"))).toContain("refresh the page");
    expect(h.createShipment).not.toHaveBeenCalled();
    expect(h.order).toMatchObject(change);
  });

  it("never books a second parcel when a booked AWB couldn't be saved, and says which AWB it was", async () => {
    given({});
    h.fails = (q) => q.set!.awbNumber === "WB1";
    expect(await refusal(createDelhiveryShipment("o1"))).toContain("AWB WB1");
    expect(h.order).toMatchObject({ awbNumber: "PENDING", fulfillmentStatus: "processing" });
    expect(h.alertAdmin).toHaveBeenCalledTimes(1);
    expect(h.alertAdmin.mock.calls[0][0].detail).toContain("WB1");

    h.fails = () => false;
    expect(await refusal(createDelhiveryShipment("o1"))).toContain("Don't create it again");
    expect(h.createShipment).toHaveBeenCalledTimes(1);

    await attachAwbNumber("o1", "WB1");
    expect(h.order).toMatchObject({ awbNumber: "WB1", fulfillmentStatus: "shipped" });
  });

  it("when Delhivery gives no clear answer: no second booking until someone has looked", async () => {
    given({});
    h.createShipment.mockRejectedValueOnce(new UnclearBookingError("may already be booked (AWB WB1)."));
    expect(await refusal(createDelhiveryShipment("o1"))).toContain("AWB WB1");
    expect(h.order).toMatchObject({ awbNumber: "PENDING", fulfillmentStatus: "processing" });
    expect(h.alertAdmin.mock.calls.map(([a]) => a.detail).join()).toContain("AWB WB1");
    expect(await refusal(createDelhiveryShipment("o1"))).toContain("already started");
    expect(h.createShipment).toHaveBeenCalledTimes(1);

    await clearShipmentClaim("o1");
    await createDelhiveryShipment("o1");
    expect(h.order).toMatchObject({ awbNumber: "WB1", fulfillmentStatus: "shipped" });
  });

  it("can be tried again when Delhivery refused, because nothing was booked", async () => {
    given({});
    h.createShipment.mockRejectedValueOnce(new Error("rejected"));
    await expect(createDelhiveryShipment("o1")).rejects.toThrow("rejected");
    expect(h.order!.awbNumber).toBeNull();
    await createDelhiveryShipment("o1");
    expect(h.order!.awbNumber).toBe("WB1");
  });

  it.each([
    ["cancelled", { fulfillmentStatus: "cancelled" }],
    ["given another AWB", { awbNumber: "OTHER" }],
  ])("doesn't overwrite an order that was %s while Delhivery was answering", async (_name, change) => {
    given({});
    h.createShipment.mockImplementationOnce(async () => {
      Object.assign(h.order!, change);
      return { waybill: "WB1" };
    });
    expect(await refusal(createDelhiveryShipment("o1"))).toContain("WB1");
    expect(h.order).toMatchObject(change);
    expect(h.order!.awbNumber).not.toBe("WB1");
    expect(h.alertAdmin.mock.calls[0][0].detail).toContain("WB1");
  });

  it.each([
    ["unpaid", UNPAID, "not paid"],
    ["cancelled", { fulfillmentStatus: "cancelled" }, "cancelled"],
    ["already shipped", { fulfillmentStatus: "shipped", awbNumber: "WB9" }, "WB9"],
  ])("refuses an order that is %s", async (_name, over, reason) => {
    given(over);
    expect(await refusal(createDelhiveryShipment("o1"))).toContain(reason);
    expect(h.createShipment).not.toHaveBeenCalled();
  });
});

describe("clearShipmentClaim", () => {
  it("never cuts off a booking that is still under way", async () => {
    given({ awbNumber: "PENDING" });
    await clearShipmentClaim("o1");
    const [, before] = h.fake.queries[0].where.match(/"updated_at" < '([^']+)'/)!;
    expect(Date.now() - new Date(before).getTime()).toBeGreaterThanOrEqual(2 * 60 * 1000);
  });

  it.each([{ awbNumber: "WB1", fulfillmentStatus: "shipped" }, { awbNumber: null }])(
    "leaves an order without a claim alone (%o)",
    async (over) => {
      given(over);
      expect(await refusal(clearShipmentClaim("o1"))).toContain("look at the order again");
      expect(h.order).toMatchObject(over);
    },
  );
});

describe("attachAwbNumber", () => {
  it.each([
    ["paid online", {}],
    ["Cash on Delivery", COD],
    ["never moved to processing", { fulfillmentStatus: "pending" }],
    ["partly refunded", { paymentStatus: "partially_refunded" }],
    ["set to shipped by hand", { fulfillmentStatus: "shipped" }],
  ])("puts the AWB on an order that is %s, and it is shipped", async (_name, over) => {
    given(over);
    await attachAwbNumber("o1", " WB1 ");
    expect(h.order).toMatchObject({ awbNumber: "WB1", fulfillmentStatus: "shipped" });
    expectOneLockedTransaction();
  });

  it.each([
    ["cancelled", { fulfillmentStatus: "cancelled" }],
    ["returned to sender", { fulfillmentStatus: "returned" }],
    ["delivered", { fulfillmentStatus: "delivered" }],
    ["never paid", { paymentStatus: "failed" }],
    ["fully refunded", { paymentStatus: "refunded" }],
  ])("refuses an order that is %s, replacing or not", async (_name, over) => {
    given(over);
    expect(await refusal(attachAwbNumber("o1", "WB1"))).toContain("can't be attached");
    given({ ...over, awbNumber: "OLD" });
    expect(await refusal(attachAwbNumber("o1", "WB1", { replace: true }))).toContain("can't be attached");
    expect(h.order!.awbNumber).toBe("OLD");
  });

  it("only overwrites an AWB when told to replace it", async () => {
    given({ fulfillmentStatus: "out_for_delivery", awbNumber: "OLD" });
    expect(await refusal(attachAwbNumber("o1", "WB1"))).toContain("Replace shipment");
    expect(h.order!.awbNumber).toBe("OLD");
    await attachAwbNumber("o1", "WB1", { replace: true });
    expect(h.order).toMatchObject({ awbNumber: "WB1", fulfillmentStatus: "out_for_delivery" });
  });

  it("refuses an AWB that is already on another order, also when replacing", async () => {
    given({});
    h.otherOrder = "AARNA-2";
    expect(await refusal(attachAwbNumber("o1", "WB1"))).toContain("already on order AARNA-2");
    given({ awbNumber: "OLD", fulfillmentStatus: "shipped" });
    expect(await refusal(attachAwbNumber("o1", "WB1", { replace: true }))).toContain("AARNA-2");
    expect(h.order!.awbNumber).toBe("OLD");
  });

  it("takes a courier's name typed there as a parcel sent by hand, as often as it's used", async () => {
    given({});
    h.otherOrder = "AARNA-2";
    await attachAwbNumber("o1", " porter ");
    expect(h.order).toMatchObject({ awbNumber: "MANUAL:porter", fulfillmentStatus: "shipped" });
  });

  it("makes two orders being given the same AWB take turns, before looking for it", async () => {
    given({});
    await attachAwbNumber("o1", "WB1");
    const [first] = h.fake.queries;
    expect(first).toMatchObject({ op: "execute", tx: 0 });
    expect(first.where).toContain("pg_advisory_xact_lock(hashtext('awb:WB1'))");
    const duplicateCheck = h.fake.queries.find((q) => q.where.includes(`"awb_number" = 'WB1'`));
    expect(duplicateCheck?.where).toContain(`"orders"."id" <> 'o1'`);
  });

  it("refuses a number that wouldn't fit, or none", async () => {
    given({});
    expect(await refusal(attachAwbNumber("o1", "1".repeat(61)))).toContain("too long");
    expect(await refusal(attachAwbNumber("o1", "  "))).toContain("required");
    expect(h.fake.queries).toEqual([]);
  });
});

describe("markOrderShippedManually", () => {
  it("records how the order went out", async () => {
    given(COD);
    await markOrderShippedManually("o1", { carrier: " Porter ", trackingReference: " ORD-9921 " });
    expect(h.order).toMatchObject({ awbNumber: "MANUAL:Porter · ORD-9921", fulfillmentStatus: "shipped" });
    expectOneLockedTransaction();
  });

  it("explains when the reference is too long, instead of failing on save", async () => {
    given({});
    const link = "https://porter.in/track_live_order?booking_id=CRN1234567890&customer_uuid=1";
    expect(await refusal(markOrderShippedManually("o1", { carrier: "Porter", trackingReference: link }))).toContain(
      "53 characters",
    );
    expect(h.fake.queries).toEqual([]);
  });

  it.each([
    ["unpaid", UNPAID, "not paid"],
    ["cancelled", { fulfillmentStatus: "cancelled" }, "cancelled"],
    ["already shipped", { fulfillmentStatus: "shipped", awbNumber: "WB9" }, "WB9"],
    ["being booked with Delhivery", { awbNumber: "PENDING" }, "already started"],
  ])("refuses an order that is %s", async (_name, over, reason) => {
    given(over);
    expect(await refusal(markOrderShippedManually("o1", { carrier: "Porter" }))).toContain(reason);
    expect(h.fake.queries.some((q) => q.op === "update")).toBe(false);
  });
});

describe("resendOrderConfirmationEmail", () => {
  it("sends the order as it is now, so a delivered COD order isn't asked for cash again", async () => {
    given({ ...COD, paymentStatus: "paid", fulfillmentStatus: "delivered" });
    await resendOrderConfirmationEmail("o1");
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({
      data: { order: { paymentMethod: "cod", paymentStatus: "paid" } },
    });
  });

  it.each(["cancelled", "returned"])("refuses an order that is %s", async (fulfillmentStatus) => {
    given({ fulfillmentStatus });
    expect(await refusal(resendOrderConfirmationEmail("o1"))).toContain(fulfillmentStatus);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});

describe("regenerateInvoicePdfBatch", () => {
  it("prints an order once and counts it once, however often its id was sent", async () => {
    given({});
    await regenerateInvoicePdfBatch(Array(201).fill("o1"));
    expect(h.printBatch.mock.calls[0][0]).toHaveLength(1);
  });

  it("still refuses more than 200 different orders", async () => {
    given({});
    const ids = Array.from({ length: 201 }, (_, i) => `o${i}`);
    expect(await refusal(regenerateInvoicePdfBatch(ids))).toContain("200");
  });
});
