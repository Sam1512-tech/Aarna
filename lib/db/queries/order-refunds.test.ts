/**
 * What a refund does to the order's status and its GST credit note, on the real
 * queries against a small in-memory shop. The credit note must never reverse
 * more tax than was charged, and a repeated webhook must change nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  shop: null as unknown as ReturnType<
    typeof import("@/lib/test-utils/fake-returns-shop").createReturnsShop
  >,
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.shop.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => fn() }));
vi.mock("@/lib/razorpay", () => ({}));
vi.mock("@/lib/delhivery", () => ({}));
vi.mock("@/lib/loyalty/notify", () => ({ notifyIfFourthOrder: async () => undefined }));
vi.mock("@/lib/security/alert-admin", () => ({
  alertAdminSuspiciousActivity: async (a: unknown) => {
    throw new Error(`unexpected alert: ${JSON.stringify(a)}`);
  },
}));

import { createReturnsShop, item, returnOf } from "@/lib/test-utils/fake-returns-shop";
import { buildCreditNoteData, type CreditNoteRow } from "./credit-notes";
import { getReturnShippingFeeForRefund, recordRefund } from "./orders";

const refund = (id: string, amount: number, returnId?: string) =>
  recordRefund({
    razorpayPaymentId: "pay_1",
    razorpayRefundId: id,
    amountRefundedPaise: amount,
    returnId,
  });
const order = () => h.shop.state.order;
const note = (i = 0) => h.shop.state.creditNotes[i] as unknown as CreditNoteRow;
const passed = (id: string, refundAmount: number, razorpayRefundId: string) =>
  returnOf(id, { status: "refunded", qcOutcome: "pass", refundAmount, razorpayRefundId });

// 1,000 + 1,000 with 400 off: 800 paid for each, at 5% GST.
beforeEach(() => {
  h.shop = createReturnsShop({ items: [item("a", 100000), item("b", 100000)] });
  order().discount = 40000;
});

describe("a refund on an order with a coupon", () => {
  it("counts the order as refunded when everything paid for its items is back or kept as the fee", async () => {
    h.shop.state.returns = [passed("a", 70100, "rfnd_a"), passed("b", 70100, "rfnd_b")];
    h.shop.state.returns[1].status = "received";
    await refund("rfnd_a", 70100);
    expect(order().paymentStatus).toBe("partially_refunded");
    h.shop.state.returns[1].status = "refunded";
    await refund("rfnd_b", 70100);
    expect(order().paymentStatus).toBe("refunded");
  });

  it("doesn't count the coupon as a fee kept back, which would settle the order too early", async () => {
    // 1,000 + 100 with 110 off: 900 and 90 paid. Only the big one came back.
    h.shop.state.items = [item("a", 100000), item("b", 10000)];
    order().discount = 11000;
    h.shop.state.returns = [passed("a", 80100, "rfnd_a")];
    await refund("rfnd_a", 80100);
    expect(order().paymentStatus).toBe("partially_refunded");
  });

  it("does not call it refunded after one item refunded at the old, higher amount", async () => {
    h.shop.state.returns = [passed("a", 90100, "rfnd_a")];
    await refund("rfnd_a", 90100);
    expect(order().paymentStatus).toBe("partially_refunded");
  });

  it("reverses tax in proportion to what was paid, so the credit note adds up to the refund", async () => {
    h.shop.state.returns = [passed("a", 70100, "rfnd_a")];
    await refund("rfnd_a", 70100);
    const n = note();
    expect(n.refundedAmount).toBe(70100);
    expect(n.taxableValue + n.cgst + n.sgst + n.igst).toBe(70100);
    // the 5% GST inside ₹701
    expect(Math.abs(n.cgst + n.sgst - (70100 * 5) / 105)).toBeLessThan(2);
    expect(n).toMatchObject({ needsReview: false, returnId: "ret-a" });
  });

  it("never reverses more tax than the item was charged", async () => {
    h.shop.state.returns = [passed("a", 90100, "rfnd_a")];
    await refund("rfnd_a", 90100);
    const n = note();
    expect(n.taxableValue + n.cgst + n.sgst + n.igst).toBe(80000);
  });

  it("puts only the ₹99 in the refund email's shipping line, not the coupon", async () => {
    h.shop.state.returns = [passed("a", 70100, "rfnd_a")];
    expect(await getReturnShippingFeeForRefund("rfnd_a")).toBe(9900);
    // A part refund whose inspection wasn't saved: the gap isn't a shipping fee.
    h.shop.state.returns = [returnOf("a", { refundAmount: 70100, razorpayRefundId: "rfnd_a" })];
    expect(await getReturnShippingFeeForRefund("rfnd_a")).toBe(0);
  });
});

describe("the refund webhook", () => {
  it("changes nothing the second time it arrives", async () => {
    h.shop.state.returns = [passed("a", 70100, "rfnd_a")];
    await refund("rfnd_a", 70100, "ret-a");
    const before = structuredClone(h.shop.state);
    expect(await refund("rfnd_a", 70100, "ret-a")).toMatchObject({ isDuplicate: true });
    expect(h.shop.state).toEqual(before);
  });

  it("notes the refund on a return whose inspection was never saved, but leaves it open", async () => {
    h.shop.state.returns = [returnOf("a", { refundAmount: 70100 })];
    await refund("rfnd_a", 70100, "ret-a");
    expect(h.shop.state.returns[0]).toMatchObject({
      status: "received",
      razorpayRefundId: "rfnd_a",
    });
    // so its credit note names the right item instead of guessing
    expect(note()).toMatchObject({ returnId: "ret-a", needsReview: false });
  });

  it("ignores a note that isn't one of this order's returns", async () => {
    h.shop.state.returns = [returnOf("a", { refundAmount: 70100 })];
    await refund("rfnd_x", 5000, "typed by hand");
    expect(h.shop.state.returns[0].razorpayRefundId).toBeNull();
  });

  it("never touches a return already settled with another refund", async () => {
    h.shop.state.returns = [passed("a", 70100, "rfnd_a")];
    await refund("rfnd_other", 5000, "ret-a");
    expect(h.shop.state.returns[0].razorpayRefundId).toBe("rfnd_a");
  });
});

describe("the credit note", () => {
  const data = (over: Partial<CreditNoteRow>) =>
    buildCreditNoteData(
      {
        // 20 Dec 2026, 1:00 AM in India; still the 19th in UTC, where the server runs
        createdAt: new Date("2026-12-19T19:30:00Z"),
        razorpayRefundId: "rfnd_a",
        ...over,
      } as CreditNoteRow,
      { ...order(), placedAt: null, gstNumber: null, invoiceNumber: null } as never,
      null,
    );

  it("carries the Indian date", () => {
    expect(data({}).creditNoteDate).toBe("20/12/2026");
  });

  it("says how the money went back: Razorpay, or UPI for Cash on Delivery", () => {
    expect(data({}).refundMethod).toBe("razorpay");
    expect(data({ razorpayRefundId: null }).refundMethod).toBe("upi");
  });
});
