/**
 * Wiring test for the customer messages the admin return actions send.
 *
 * Runs the REAL `updateReturnStatus` and `markReturnQc` with everything outside
 * them — the database, Razorpay, Delhivery, WhatsApp sending — replaced by
 * recorders, so what's asserted is exactly what would have been sent.
 *
 * What it guards: a customer who asked for an EXCHANGE must never be sent
 * refund wording (the "we've received your return… your refund of ₹X" template,
 * or a QC-failed line built around a refund), while a RETURN keeps getting
 * exactly the messages it always did.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  /** A query-builder stand-in: every method returns itself, and awaiting it yields `result()`. */
  function chain(result: () => unknown) {
    const c: Record<string, unknown> = {};
    for (const m of ["from", "innerJoin", "leftJoin", "where", "limit", "for", "set", "returning", "orderBy"]) {
      c[m] = () => c;
    }
    c.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(result()).then(res, rej);
    c.catch = (rej: (e: unknown) => unknown) => Promise.resolve(result()).catch(rej);
    return c;
  }
  return {
    chain,
    notifyWhatsApp: vi.fn(async (_input: unknown) => {}),
    createRefund: vi.fn(async (..._args: unknown[]) => ({ id: "rfnd_test" })),
    applyStockMovement: vi.fn(async (..._args: unknown[]) => ({ missing: 0 })),
    fetchWaybill: vi.fn(async () => "WB-REQUESTED"),
    createShipment: vi.fn(async (..._args: unknown[]) => ({ waybill: "AWB-EXC-1" })),
    alertAdmin: vi.fn(async (_input: unknown) => {}),
    requireAdmin: vi.fn(async () => ({ id: "admin-1" })),
    state: {
      selectQueue: [] as unknown[][],
      /** Results handed out one per db.update() call, before falling back to updateResult. */
      updateQueue: [] as unknown[][],
      updateResult: [] as unknown[],
      txSelectQueue: [] as unknown[][],
      txUpdateResult: [] as unknown[],
      /** How many times the code reached for db.update(). */
      updateCalls: 0,
      /** The WHERE condition of each db.update(), in order. */
      updateWheres: [] as unknown[],
    },
  };
});

// and / eq / like return descriptions of themselves so a test can read back
// which conditions a write was actually guarded by.
vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ and: conditions }),
  desc: () => ({}),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  inArray: () => ({}),
  isNull: () => ({}),
  like: (col: unknown, pattern: unknown) => ({ like: [col, pattern] }),
  notInArray: () => ({}),
  sql: Object.assign(() => ({}), {}),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db", () => {
  const table = () => new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : `col:${String(p)}`) });
  const schema = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : table()) });
  const db = {
    select: () => h.chain(() => h.state.selectQueue.shift() ?? []),
    update: () => {
      h.state.updateCalls++;
      const c = h.chain(() =>
        h.state.updateQueue.length ? h.state.updateQueue.shift() : h.state.updateResult,
      );
      // remember what each write was guarded by
      c.where = (condition: unknown) => {
        h.state.updateWheres.push(condition);
        return c;
      };
      return c;
    },
    transaction: async (cb: (tx: unknown) => unknown) =>
      cb({
        select: () => h.chain(() => h.state.txSelectQueue.shift() ?? []),
        update: () => h.chain(() => h.state.txUpdateResult),
      }),
  };
  return { db, schema };
});
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: h.requireAdmin }));
vi.mock("@/lib/delhivery", () => ({
  fetchWaybill: h.fetchWaybill,
  createShipment: h.createShipment,
}));
vi.mock("@/lib/razorpay", () => ({
  createRefund: h.createRefund,
  razorpayApiErrorDetail: () => null,
  getRazorpayClient: () => ({
    payments: { fetch: async () => ({ amount_refunded: 0, refunds: { items: [] } }) },
  }),
}));
vi.mock("@/lib/db/queries/orders", () => ({
  insertCodRefundCreditNote: vi.fn(),
  updateOrderRefundStatus: vi.fn(),
}));
vi.mock("@/lib/db/queries/inventory", () => ({
  applyStockMovement: h.applyStockMovement,
  lockVariants: async () => {},
  // No replacement put aside yet, in every one of these tests.
  getStockTakenByOrder: async () => [],
}));
vi.mock("@/lib/whatsapp/notify", async (orig) => ({
  ...(await orig<typeof import("@/lib/whatsapp/notify")>()),
  notifyWhatsApp: h.notifyWhatsApp,
}));
vi.mock("@/lib/audit/log-admin-action", () => ({ logAdminAction: vi.fn() }));
vi.mock("@/lib/security/alert-admin", () => ({ alertAdminSuspiciousActivity: h.alertAdmin }));

import { ActionError } from "@/lib/action-error";
import {
  createExchangeShipment,
  markExchangeDeliveredManually,
  markExchangeShippedManually,
  markReturnQc,
  updateReturnStatus,
} from "./returns";

const ADDRESS = {
  fullName: "Priya Sharma",
  line1: "12 MG Road",
  pincode: "560001",
  city: "Bengaluru",
  state: "Karnataka",
  phone: "9999999999",
};

type Kind = "return" | "exchange";

const statusRow = (type: Kind, status: string) => ({
  status,
  type,
  refundAmount: type === "return" ? 90100 : 100000,
  razorpayPaymentId: "pay_1",
  reversePickupAwb: null,
  discount: 0,
  lineTotal: 100000,
  orderId: "order-1",
  orderNumber: "AARNA-000123",
  phone: "9999999999",
  whatsappOptIn: true,
  shippingAddress: ADDRESS,
});

const qcRow = (type: Kind) => ({
  status: "received",
  type,
  desiredVariantId: type === "exchange" ? "variant-2" : null,
  refundAmount: type === "return" ? 90100 : 100000,
  lineTotal: 100000,
  variantId: "variant-1",
  quantity: 1,
  orderId: "order-1",
  orderNumber: "AARNA-000123",
  phone: "9999999999",
  whatsappOptIn: true,
  shippingAddress: ADDRESS,
  razorpayPaymentId: "pay_1",
  paymentMethod: "prepaid",
  discount: 0,
  refundUpiId: null,
});

function givenStatusUpdate(type: Kind, from: string) {
  h.state.selectQueue = [[statusRow(type, from)]];
  h.state.updateResult = [{ id: "ret-1" }];
}

function givenQc(type: Kind, outcome: "pass" | "fail") {
  // an exchange QC *pass* also looks for stock already put aside (none yet)
  h.state.txSelectQueue =
    type === "exchange" && outcome === "pass" ? [[qcRow(type)], []] : [[qcRow(type)]];
  h.state.txUpdateResult = [{ id: "ret-1" }];
}

const sentTemplates = () =>
  h.notifyWhatsApp.mock.calls.map((c) => (c[0] as { templateKey: string }).templateKey);
const sentWith = (templateKey: string) =>
  h.notifyWhatsApp.mock.calls
    .map((c) => c[0] as { templateKey: string; bodyValues: string[] })
    .find((c) => c.templateKey === templateKey);

beforeEach(() => {
  h.notifyWhatsApp.mockClear();
  h.createRefund.mockClear();
  h.applyStockMovement.mockClear();
  h.createShipment.mockClear();
  h.alertAdmin.mockClear();
  h.state.updateQueue = [];
  h.state.txSelectQueue = [];
  h.state.updateCalls = 0;
  h.state.updateWheres = [];
  h.requireAdmin.mockClear();
});

describe("marking a request 'received'", () => {
  it("tells an exchange customer about their exchange — never about a refund", async () => {
    givenStatusUpdate("exchange", "picked");
    await updateReturnStatus("ret-1", "received");
    expect(sentTemplates()).toEqual(["exchange_received"]);
    expect(sentTemplates()).not.toContain("return_received");
    // just name + order number: no refund amount anywhere in the message
    expect(sentWith("exchange_received")?.bodyValues).toEqual(["Priya", "AARNA-000123"]);
  });

  it("still sends the 'we've received your return' message for a return, unchanged", async () => {
    givenStatusUpdate("return", "picked");
    await updateReturnStatus("ret-1", "received");
    expect(h.notifyWhatsApp).toHaveBeenCalledTimes(1);
    expect(sentWith("return_received")?.bodyValues).toEqual(["Priya", "AARNA-000123", "901"]);
  });

  it("does not resend when the request was already received", async () => {
    givenStatusUpdate("return", "received");
    await updateReturnStatus("ret-1", "received");
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });
});

describe("the other status messages an exchange gets are untouched", () => {
  it("approval still tells the customer it's an exchange", async () => {
    givenStatusUpdate("exchange", "requested");
    await updateReturnStatus("ret-1", "approved");
    expect(sentWith("return_approved")?.bodyValues).toEqual(["Priya", "exchange", "AARNA-000123"]);
  });
});

describe("QC fails", () => {
  it("an exchange failing with no refund is not told about a refund at all", async () => {
    givenQc("exchange", "fail");
    await markReturnQc("ret-1", { outcome: "fail", partialPercent: 0, note: "Clear signs of wear on the piece" });
    const sent = sentWith("return_qc_failed");
    expect(sent?.bodyValues[3]).toBe("We're unable to go ahead with the exchange for this item.");
    expect(sent?.bodyValues[3].toLowerCase()).not.toContain("refund");
    expect(h.createRefund).not.toHaveBeenCalled();
  });

  it("an exchange failing with a partial refund says so only because money is moving", async () => {
    givenQc("exchange", "fail");
    await markReturnQc("ret-1", { outcome: "fail", partialPercent: 50, note: "Clear signs of wear on the piece" });
    expect(h.createRefund).toHaveBeenCalledTimes(1);
    expect(h.createRefund.mock.calls[0][1]).toBe(50000);
    expect(sentWith("return_qc_failed")?.bodyValues[3]).toBe(
      "We're unable to go ahead with the exchange for this item, so a refund of ₹500 is on its way to you.",
    );
  });

  it("a return failing with no refund keeps its exact wording", async () => {
    givenQc("return", "fail");
    await markReturnQc("ret-1", { outcome: "fail", partialPercent: 0, note: "Clear signs of wear on the piece" });
    expect(sentWith("return_qc_failed")?.bodyValues[3]).toBe("No refund could be issued for this item.");
  });

  it("a return failing with a full refund keeps its exact wording", async () => {
    givenQc("return", "fail");
    await markReturnQc("ret-1", { outcome: "fail", partialPercent: 100, note: "Clear signs of wear on the piece" });
    expect(sentWith("return_qc_failed")?.bodyValues[3]).toBe(
      "A refund of ₹901 has been processed to your original payment method.",
    );
  });
});

describe("QC passes", () => {
  it("an exchange passing sends no money and no refund message, and restocks the returned piece", async () => {
    givenQc("exchange", "pass");
    await markReturnQc("ret-1", { outcome: "pass" });
    expect(h.createRefund).not.toHaveBeenCalled();
    expect(sentTemplates()).not.toContain("refund_processed");
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
    // the replacement out, the returned piece in
    expect(h.applyStockMovement.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      [[{ variantId: "variant-2", quantity: 1 }], -1],
      [[{ variantId: "variant-1", quantity: 1 }], 1],
    ]);
  });

  it("a return passing refunds, and leaves the message to Razorpay's webhook", async () => {
    givenQc("return", "pass");
    await markReturnQc("ret-1", { outcome: "pass" });
    expect(h.createRefund).toHaveBeenCalledTimes(1);
    // the webhook sends refund_processed; sending it here too made it arrive twice
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });
});

// ── the "your replacement is on its way" message ────────────────────────────

const shipRow = (over: Record<string, unknown> = {}) => ({
  returnId: "ret-1",
  status: "refunded",
  qcOutcome: "pass",
  type: "exchange",
  outboundAwb: null,
  desiredVariantId: "variant-2",
  orderId: "order-1",
  orderNumber: "AARNA-000123",
  phone: "9999999999",
  whatsappOptIn: true,
  quantity: 1,
  shippingAddress: ADDRESS,
  total: 250000,
  ...over,
});

/** A passed exchange with the replacement in stock, ready to ship. */
function givenShippableExchange(row = shipRow()) {
  h.state.selectQueue = [[row], [{ weightGrams: null }]];
  h.state.txUpdateResult = [{ id: "ret-1" }]; // the claim
}

describe("booking the replacement through Delhivery", () => {
  it("tells the customer, with the tracking number Delhivery confirmed", async () => {
    givenShippableExchange();
    // the final conditional write returns the saved row
    h.state.updateQueue = [[{ id: "ret-1", outboundAwb: "AWB-EXC-1" }]];
    await createExchangeShipment("ret-1");
    expect(sentTemplates()).toEqual(["exchange_shipped"]);
    expect(sentWith("exchange_shipped")?.bodyValues).toEqual([
      "Priya",
      "AARNA-000123",
      "Delhivery · tracking number AWB-EXC-1",
    ]);
  });

  it("uses the waybill Delhivery confirmed, not the one we asked for", async () => {
    givenShippableExchange();
    h.state.updateQueue = [[{ id: "ret-1", outboundAwb: "AWB-CONFIRMED" }]];
    h.fetchWaybill.mockResolvedValueOnce("WB-ASKED-FOR");
    h.createShipment.mockResolvedValueOnce({ waybill: "AWB-CONFIRMED" });
    await createExchangeShipment("ret-1");
    expect(sentWith("exchange_shipped")?.bodyValues[2]).toBe(
      "Delhivery · tracking number AWB-CONFIRMED",
    );
  });

  it("does NOT announce a shipment that was booked but never recorded", async () => {
    givenShippableExchange();
    // the claim worked, but the return changed state mid-request so the final write matched nothing
    h.state.updateQueue = [[]];
    await expect(createExchangeShipment("ret-1")).rejects.toThrow();
    expect(h.createShipment).toHaveBeenCalledTimes(1);
    expect(h.alertAdmin).toHaveBeenCalledTimes(1);
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });

  it("sends nothing when Delhivery rejects the booking", async () => {
    givenShippableExchange();
    h.state.updateQueue = [[{ id: "ret-1" }]];
    h.createShipment.mockRejectedValueOnce(new ActionError("Delhivery: bad pincode"));
    await expect(createExchangeShipment("ret-1")).rejects.toThrow("bad pincode");
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });

  it("sends nothing for a return that isn't an exchange", async () => {
    givenShippableExchange(shipRow({ type: "return" }));
    await expect(createExchangeShipment("ret-1")).rejects.toThrow(/Only exchanges/);
    expect(h.createShipment).not.toHaveBeenCalled();
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });

  it("sends nothing when QC hasn't passed yet", async () => {
    givenShippableExchange(shipRow({ status: "received", qcOutcome: null }));
    await expect(createExchangeShipment("ret-1")).rejects.toThrow(/QC must pass/);
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });
});

describe("recording a replacement sent some other way", () => {
  it("tells the customer the carrier and their tracking reference", async () => {
    givenShippableExchange();
    h.state.txUpdateResult = [{ id: "ret-1", outboundAwb: "MANUAL:Porter · ORD-9921" }];
    await markExchangeShippedManually("ret-1", { carrier: "Porter", trackingReference: "ORD-9921" });
    expect(sentWith("exchange_shipped")?.bodyValues).toEqual([
      "Priya",
      "AARNA-000123",
      "Porter · ORD-9921",
    ]);
    // no Delhivery involved
    expect(h.createShipment).not.toHaveBeenCalled();
  });

  it("tells the customer just the carrier when there is no reference (hand-delivered)", async () => {
    givenShippableExchange();
    h.state.txUpdateResult = [{ id: "ret-1", outboundAwb: "MANUAL:hand-delivered" }];
    await markExchangeShippedManually("ret-1", { carrier: "hand-delivered" });
    expect(sentWith("exchange_shipped")?.bodyValues[2]).toBe("hand-delivered");
  });

  it("cleans up what the admin typed so WhatsApp accepts it", async () => {
    givenShippableExchange();
    h.state.txUpdateResult = [{ id: "ret-1", outboundAwb: "MANUAL:x" }];
    await markExchangeShippedManually("ret-1", {
      carrier: "Porter\nExpress",
      trackingReference: "AB\t12    34",
    });
    const via = sentWith("exchange_shipped")?.bodyValues[2] ?? "";
    expect(via).toBe("Porter Express · AB 12 34");
  });

  it("sends nothing when the request lost the race (status changed meanwhile)", async () => {
    givenShippableExchange();
    h.state.txUpdateResult = []; // the conditional write matched no row
    await expect(markExchangeShippedManually("ret-1", { carrier: "Porter" })).rejects.toThrow(
      /status changed/,
    );
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });

  it("sends nothing when a shipment already exists", async () => {
    givenShippableExchange(shipRow({ outboundAwb: "AWB-OLD" }));
    await expect(markExchangeShippedManually("ret-1", { carrier: "Porter" })).rejects.toThrow(
      /already exists/,
    );
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
  });
});

// ── closing out a replacement that was sent by hand ─────────────────────────

const deliveredRow = (over: Record<string, unknown> = {}) => ({
  status: "exchange_shipped",
  type: "exchange",
  outboundAwb: "MANUAL:Porter · ORD-9921",
  ...over,
});

describe("marking a hand-delivered replacement as delivered", () => {
  it("marks it delivered, and tells nobody — no message, no stock change, no Delhivery", async () => {
    h.state.selectQueue = [[deliveredRow()]];
    h.state.updateResult = [{ id: "ret-1" }];
    await expect(markExchangeDeliveredManually("ret-1")).resolves.toEqual({ id: "ret-1" });
    expect(h.state.updateCalls).toBe(1);
    expect(h.notifyWhatsApp).not.toHaveBeenCalled();
    expect(h.applyStockMovement).not.toHaveBeenCalled();
    expect(h.createShipment).not.toHaveBeenCalled();
  });

  it("works for a hand-delivered one with no tracking reference", async () => {
    h.state.selectQueue = [[deliveredRow({ outboundAwb: "MANUAL:hand-delivered" })]];
    h.state.updateResult = [{ id: "ret-1" }];
    await expect(markExchangeDeliveredManually("ret-1")).resolves.toBeTruthy();
  });

  it("refuses a replacement Delhivery is carrying — its tracking closes that one", async () => {
    h.state.selectQueue = [[deliveredRow({ outboundAwb: "55173410000044" })]];
    await expect(markExchangeDeliveredManually("ret-1")).rejects.toThrow(/Delhivery/);
    expect(h.state.updateCalls).toBe(0);
  });

  it("refuses one that hasn't been shipped yet", async () => {
    h.state.selectQueue = [[deliveredRow({ status: "refunded", outboundAwb: null })]];
    await expect(markExchangeDeliveredManually("ret-1")).rejects.toThrow(/shipped first/);
    expect(h.state.updateCalls).toBe(0);
  });

  it("refuses one already marked delivered", async () => {
    h.state.selectQueue = [[deliveredRow({ status: "exchange_delivered" })]];
    await expect(markExchangeDeliveredManually("ret-1")).rejects.toThrow(/already marked delivered/);
    expect(h.state.updateCalls).toBe(0);
  });

  it("refuses a plain return", async () => {
    h.state.selectQueue = [[deliveredRow({ type: "return" })]];
    await expect(markExchangeDeliveredManually("ret-1")).rejects.toThrow(/Only exchanges/);
    expect(h.state.updateCalls).toBe(0);
  });

  it("refuses a return that doesn't exist", async () => {
    h.state.selectQueue = [[]];
    await expect(markExchangeDeliveredManually("nope")).rejects.toThrow(/not found/);
    expect(h.state.updateCalls).toBe(0);
  });

  it("reports a lost race instead of claiming success (changed between the read and the write)", async () => {
    h.state.selectQueue = [[deliveredRow()]];
    h.state.updateResult = []; // the conditional write matched no row
    await expect(markExchangeDeliveredManually("ret-1")).rejects.toThrow(/status changed/);
  });

  it("only lets the write land on a request that is still shipped AND still manual", async () => {
    h.state.selectQueue = [[deliveredRow()]];
    h.state.updateResult = [{ id: "ret-1" }];
    await markExchangeDeliveredManually("ret-1");
    const where = JSON.stringify(h.state.updateWheres[0]);
    // still "exchange_shipped" — so a request that changed meanwhile is left alone…
    expect(where).toContain('{"eq":["col:status","exchange_shipped"]}');
    // …and still carrying a hand-recorded reference — so a Delhivery waybill never matches
    expect(where).toContain('{"like":["col:outboundAwb","MANUAL:%"]}');
  });

  it("checks the caller is an admin before reading or writing anything", async () => {
    h.requireAdmin.mockRejectedValueOnce(new Error("Unauthorized — admin access required"));
    h.state.selectQueue = [[deliveredRow()]];
    await expect(markExchangeDeliveredManually("ret-1")).rejects.toThrow(/Unauthorized/);
    expect(h.state.updateCalls).toBe(0);
    expect(h.state.selectQueue).toHaveLength(1); // never even read the return
  });
});
