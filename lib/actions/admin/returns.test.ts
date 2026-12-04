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
    return c;
  }
  return {
    chain,
    notifyWhatsApp: vi.fn(async (_input: unknown) => {}),
    createRefund: vi.fn(async (..._args: unknown[]) => ({ id: "rfnd_test" })),
    applyStockMovement: vi.fn(async (..._args: unknown[]) => {}),
    state: {
      selectQueue: [] as unknown[][],
      updateResult: [] as unknown[],
      txSelectQueue: [] as unknown[][],
      txUpdateResult: [] as unknown[],
    },
  };
});

vi.mock("drizzle-orm", () => ({
  and: () => ({}),
  desc: () => ({}),
  eq: () => ({}),
  isNull: () => ({}),
  notInArray: () => ({}),
  sql: Object.assign(() => ({}), {}),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db", () => {
  const table = () => new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : `col:${String(p)}`) });
  const schema = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : table()) });
  const db = {
    select: () => h.chain(() => h.state.selectQueue.shift() ?? []),
    update: () => h.chain(() => h.state.updateResult),
    transaction: async (cb: (tx: unknown) => unknown) =>
      cb({
        select: () => h.chain(() => h.state.txSelectQueue.shift() ?? []),
        update: () => h.chain(() => h.state.txUpdateResult),
      }),
  };
  return { db, schema };
});
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: async () => ({ id: "admin-1" }) }));
vi.mock("@/lib/delhivery", () => ({
  requestReversePickup: async () => ({ waybill: "AWB-TEST" }),
  fetchWaybill: vi.fn(),
  createShipment: vi.fn(),
}));
vi.mock("@/lib/razorpay", () => ({
  createRefund: h.createRefund,
  razorpayApiErrorDetail: () => null,
}));
vi.mock("@/lib/db/queries/orders", () => ({
  insertCodRefundCreditNote: vi.fn(),
  sumRetainedReturnFees: vi.fn(),
}));
vi.mock("@/lib/db/queries/inventory", () => ({ applyStockMovement: h.applyStockMovement }));
vi.mock("@/lib/whatsapp/notify", async (orig) => ({
  ...(await orig<typeof import("@/lib/whatsapp/notify")>()),
  notifyWhatsApp: h.notifyWhatsApp,
}));
vi.mock("@/lib/audit/log-admin-action", () => ({ logAdminAction: vi.fn() }));
vi.mock("@/lib/security/alert-admin", () => ({ alertAdminSuspiciousActivity: vi.fn() }));

import { markReturnQc, updateReturnStatus } from "./returns";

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
  paymentMethod: "razorpay",
  refundUpiId: null,
});

function givenStatusUpdate(type: Kind, from: string) {
  h.state.selectQueue = [[statusRow(type, from)]];
  h.state.updateResult = [{ id: "ret-1" }];
}

function givenQc(type: Kind, outcome: "pass" | "fail") {
  // an exchange QC *pass* also re-checks the replacement variant's stock
  h.state.txSelectQueue =
    type === "exchange" && outcome === "pass" ? [[qcRow(type)], [{ stock: 5 }]] : [[qcRow(type)]];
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
    expect(h.applyStockMovement).toHaveBeenCalledTimes(1);
  });

  it("a return passing still refunds and sends the refund message, unchanged", async () => {
    givenQc("return", "pass");
    await markReturnQc("ret-1", { outcome: "pass" });
    expect(h.createRefund).toHaveBeenCalledTimes(1);
    expect(sentWith("refund_processed")?.bodyValues).toEqual([
      "Priya",
      "901",
      "AARNA-000123",
      "5–7 business days",
    ]);
  });
});
