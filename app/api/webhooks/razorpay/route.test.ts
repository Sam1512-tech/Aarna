/**
 * Razorpay's webhook, with the database and messages faked: who is told what when
 * a payment lands late, and what happens when one try is declined.
 */
import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  missingPieces: 0,
  wasCancelled: false,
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
    return { won: true, invoiceNumber: "AL/26-27/00300", missingPieces: h.missingPieces, wasCancelled: h.wasCancelled };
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
  Object.assign(h, { missingPieces: 0, wasCancelled: false, alerts: [], invoices: [], emails: 0, paidCalls: 0 });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("payment.captured", () => {
  it("normal payment: nobody is alerted, and the emailed invoice says paid", async () => {
    expect((await deliver("payment.captured")).status).toBe(200);
    expect(h.alerts).toEqual([]);
    expect(h.invoices).toMatchObject([{ paymentStatus: "paid" }]);
    expect(h.emails).toBe(1);
  });

  it("tells the admins when its pieces had gone to someone else, without holding up the customer", async () => {
    h.missingPieces = 1;
    expect((await deliver("payment.captured")).status).toBe(200);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0].detail).toMatch(/AARNA-001500.* 1 piece of it had gone to someone else/);
    expect(h.alerts[0].detail).toMatch(/if you cancel it after that, add the piece back/);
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
    expect(h.paidCalls).toBe(0);
    expect(h.emails).toBe(0);
  });
});

it("a forged event is refused", async () => {
  expect((await deliver("payment.captured", "0".repeat(64))).status).toBe(401);
  expect(h.paidCalls).toBe(0);
});
