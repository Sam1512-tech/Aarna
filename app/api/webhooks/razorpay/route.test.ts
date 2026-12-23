/**
 * Razorpay's webhook, with the database and messages faked: what happens when a
 * payment lands after its pieces went back on sale, and when one try is declined.
 */
import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  needsStock: false,
  wasCancelled: false,
  movement: { missing: 0 } as { missing: number } | Error,
  moved: [] as unknown[][],
  alerts: [] as Array<{ event: string; detail: string }>,
  invoices: [] as Array<{ paymentStatus: string }>,
  emails: 0,
  paidCalls: 0,
}));

vi.mock("@/lib/db/queries/orders", () => ({
  getOrderByRazorpayId: async () => ({
    id: "o1",
    orderNumber: "AARNA-001500",
    paymentStatus: "pending",
    couponCode: null,
    customerId: "cust-1",
    email: "asha@example.com",
    phone: "9876543210",
    total: 200000,
    shippingAddress: { fullName: "Asha Rao" },
    orderItems: [{ variantId: "v1", quantity: 1 }],
  }),
  markOrderPaid: async () => {
    h.paidCalls += 1;
    return { won: true, invoiceNumber: "AL/26-27/00300", needsStockDecrement: h.needsStock, wasCancelled: h.wasCancelled };
  },
  buildInvoiceData: (order: { paymentStatus: string }) => {
    h.invoices.push(order);
    return {};
  },
  clearPurchasedCartItems: async () => undefined,
  checkCouponPerCustomerOverage: async () => null,
  getReturnShippingFeeForRefund: async () => 0,
  incrementCouponUsage: async () => true,
  recordRefund: async () => null,
}));
vi.mock("@/lib/db/queries/inventory", () => ({
  applyStockMovement: async (...args: unknown[]) => {
    h.moved.push(args);
    if (h.movement instanceof Error) throw h.movement;
    return h.movement;
  },
}));
vi.mock("@/lib/invoice/generate", () => ({ generateInvoicePdf: async () => Buffer.from("pdf") }));
vi.mock("@/lib/resend", () => ({ sendEmail: async () => void (h.emails += 1) }));
vi.mock("@/lib/whatsapp/notify", () => ({
  notifyWhatsApp: async () => undefined,
  firstNameFromAddress: () => "Asha",
  rupees: String,
}));
vi.mock("@/lib/security/alert-admin", () => ({
  alertAdminSuspiciousActivity: async (a: { event: string; detail: string }) => void h.alerts.push(a),
}));
vi.mock("@/lib/loyalty/notify", () => ({ notifyIfFourthOrder: async () => undefined }));

import { POST } from "./route";

function deliver(event: string, signature?: string) {
  const body = JSON.stringify({ event, payload: { payment: { entity: { id: "pay_1", order_id: "rzp_1" } } } });
  const good = crypto.createHmac("sha256", "hook-secret").update(body).digest("hex");
  return POST(
    new Request("http://localhost/api/webhooks/razorpay", {
      method: "POST",
      headers: { "x-razorpay-signature": signature ?? good },
      body,
    }),
  );
}

beforeEach(() => {
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", "hook-secret");
  Object.assign(h, { needsStock: false, wasCancelled: false, movement: { missing: 0 }, moved: [], alerts: [], invoices: [], emails: 0, paidCalls: 0 });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("payment.captured", () => {
  it("normal payment: stock was already set aside, and the emailed invoice says paid", async () => {
    expect((await deliver("payment.captured")).status).toBe(200);
    expect(h.moved).toEqual([]);
    expect(h.alerts).toEqual([]);
    expect(h.invoices).toMatchObject([{ paymentStatus: "paid" }]);
    expect(h.emails).toBe(1);
  });

  it("paid after the pieces went back on sale: takes them again, quietly if they're there", async () => {
    h.needsStock = true;
    await deliver("payment.captured");
    expect(h.moved).toEqual([[[{ variantId: "v1", quantity: 1 }], -1, "sale", "AARNA-001500"]]);
    expect(h.alerts).toEqual([]);
  });

  it("…and tells the admins if someone else had bought them, without holding up the customer", async () => {
    h.needsStock = true;
    h.movement = { missing: 1 };
    expect((await deliver("payment.captured")).status).toBe(200);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0].detail).toMatch(/AARNA-001500.*already been sold to someone else/);
    expect(h.emails).toBe(1);
  });

  it("…and if the stock couldn't be changed at all", async () => {
    h.needsStock = true;
    h.movement = new Error("connection dropped");
    expect((await deliver("payment.captured")).status).toBe(200);
    expect(h.alerts[0].detail).toMatch(/stock count is now too high/);
    expect(h.emails).toBe(1);
  });

  it("paid after an admin had cancelled it: the admins are told, since it's open again", async () => {
    h.wasCancelled = true;
    expect((await deliver("payment.captured")).status).toBe(200);
    expect(h.alerts).toMatchObject([{ event: "Payment received for a cancelled order" }]);
    expect(h.emails).toBe(1);
  });
});

describe("payment.failed", () => {
  it("one declined try changes nothing: the customer may be trying again in the same window", async () => {
    expect((await deliver("payment.failed")).status).toBe(200);
    expect(h.moved).toEqual([]);
    expect(h.paidCalls).toBe(0);
    expect(h.emails).toBe(0);
  });
});

it("a forged event is refused", async () => {
  expect((await deliver("payment.captured", "0".repeat(64))).status).toBe(401);
  expect(h.paidCalls).toBe(0);
});
