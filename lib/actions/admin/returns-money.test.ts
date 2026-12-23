/**
 * The admin return actions where money, stock or a real parcel is at stake:
 * inspection, refunds, exchange stock, pickups and replacement shipments.
 *
 * Runs the REAL actions and the real queries behind them against a small
 * in-memory shop that undoes a failed transaction. Razorpay, Delhivery and
 * WhatsApp are recorders. What's asserted is what must never happen: a refund
 * paid twice, a piece taken from stock twice or not at all, a second parcel.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionError, actionErrorMessage } from "@/lib/action-error";

const h = vi.hoisted(() => ({
  shop: null as unknown as ReturnType<
    typeof import("@/lib/test-utils/fake-returns-shop").createReturnsShop
  >,
  /** What Razorpay has on its side. */
  refunds: [] as { id: string; amount: number; status: string; notes: Record<string, string> }[],
  razorpayDown: false,
  messages: [] as { templateKey: string; bodyValues: string[] }[],
  alerts: [] as { event: string; detail: string }[],
  createRefund: vi.fn(),
  requestReversePickup: vi.fn(),
  fetchWaybill: vi.fn(),
  createShipment: vi.fn(),
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.shop.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => fn() }));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: async () => ({ id: "admin-1" }) }));
vi.mock("@/lib/delhivery", () => ({
  requestReversePickup: h.requestReversePickup,
  fetchWaybill: h.fetchWaybill,
  createShipment: h.createShipment,
}));
vi.mock("@/lib/razorpay", () => ({
  createRefund: h.createRefund,
  razorpayApiErrorDetail: () => null,
  getRazorpayClient: () => ({
    payments: {
      fetchMultipleRefund: async () => {
        if (h.razorpayDown) throw new Error("socket hang up");
        return { items: h.refunds };
      },
    },
  }),
}));
vi.mock("@/lib/whatsapp/notify", async (orig) => ({
  ...(await orig<typeof import("@/lib/whatsapp/notify")>()),
  notifyWhatsApp: async (m: (typeof h.messages)[number]) => void h.messages.push(m),
}));
vi.mock("@/lib/loyalty/notify", () => ({ notifyIfFourthOrder: async () => undefined }));
vi.mock("@/lib/audit/log-admin-action", () => ({ logAdminAction: async () => undefined }));
vi.mock("@/lib/security/alert-admin", () => ({
  alertAdminSuspiciousActivity: async (a: (typeof h.alerts)[number]) => void h.alerts.push(a),
}));

import { createReturnsShop, item, returnOf, type ShopState } from "@/lib/test-utils/fake-returns-shop";
import { recordRefund } from "@/lib/db/queries/orders";
import {
  getAdminReturns,
  markReturnQc,
  recordCodRefundSent,
  recordReturnRefundedExternally,
  updateReturnStatus,
} from "./returns";

const NOTE = "Clear signs of wear on the piece";
const ret = (i = 0) => h.shop.state.returns[i];
const templates = () => h.messages.map((m) => m.templateKey);
const message = async (promise: Promise<unknown>) => {
  const err = await promise.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ActionError);
  return actionErrorMessage(err, "");
};

function open(start: Partial<ShopState>, order: Record<string, unknown> = {}) {
  h.shop = createReturnsShop(start);
  Object.assign(h.shop.state.order, order);
}

/** Razorpay's webhook telling us about a refund it has processed. */
const webhook = (refund: (typeof h.refunds)[number]) =>
  recordRefund({
    razorpayPaymentId: "pay_1",
    razorpayRefundId: refund.id,
    amountRefundedPaise: refund.amount,
    returnId: refund.notes.returnId,
  });

beforeEach(() => {
  h.refunds = [];
  h.razorpayDown = false;
  h.messages = [];
  h.alerts = [];
  h.createRefund.mockReset().mockImplementation(async (_pay, amount, notes) => {
    const refund = { id: `rfnd_${h.refunds.length + 1}`, amount, status: "processed", notes };
    h.refunds.push(refund);
    return refund;
  });
  h.requestReversePickup.mockReset().mockResolvedValue({ waybill: "PICKUP-1" });
  h.fetchWaybill.mockReset().mockResolvedValue("AWB-1");
  h.createShipment.mockReset().mockResolvedValue({ waybill: "AWB-1" });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

/** Fails the next write to `returns` that sets these columns, once. */
function loseNextSave(columns: Record<string, unknown>) {
  let armed = true;
  h.shop.failOn = (q) => {
    const hit =
      armed && q.op === "update" && q.table === "returns" &&
      Object.entries(columns).every(([k, v]) => q.set?.[k] === v);
    if (!hit) return null;
    armed = false;
    return new Error("connection terminated");
  };
}

describe("a prepaid return passes inspection", () => {
  beforeEach(() =>
    open({
      items: [item("a", 100000)],
      returns: [returnOf("a", { refundAmount: 90100 })],
      stock: { "variant-of-a": 2 },
    }),
  );

  it("refunds once, puts the piece back, and leaves the message to Razorpay's webhook", async () => {
    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.refunds.map((r) => r.amount)).toEqual([90100]);
    expect(h.shop.state.stock["variant-of-a"]).toBe(3);
    // The webhook sends refund_processed. Sent here too, the customer got it twice.
    expect(templates()).toEqual([]);

    await webhook(h.refunds[0]);
    expect(h.shop.state.order.paymentStatus).toBe("refunded");
  });

  it("does not pay twice when the save fails after the money was sent", async () => {
    loseNextSave({ status: "refunded" });
    await expect(markReturnQc("ret-a", { outcome: "pass" })).rejects.toThrow();
    expect(ret().status).toBe("received");
    // Razorpay reports the refund before the admin tries again.
    await webhook(h.refunds[0]);
    expect(ret()).toMatchObject({ status: "received", razorpayRefundId: "rfnd_1" });

    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.createRefund).toHaveBeenCalledTimes(1);
    expect(ret()).toMatchObject({ status: "refunded", razorpayRefundId: "rfnd_1", refundAmount: 90100 });
    expect(h.shop.state.order.paymentStatus).toBe("refunded");
    expect(h.shop.state.stock["variant-of-a"]).toBe(3);
  });

  it("does not pay twice when the answer from Razorpay never arrived", async () => {
    h.createRefund.mockImplementationOnce(async (_pay, amount, notes) => {
      h.refunds.push({ id: "rfnd_1", amount, status: "processed", notes });
      throw new Error("socket hang up");
    });
    await expect(markReturnQc("ret-a", { outcome: "pass" })).rejects.toThrow();
    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.refunds).toHaveLength(1);
    expect(ret().razorpayRefundId).toBe("rfnd_1");
  });

  it("refuses a second try with a different result, naming what was already sent", async () => {
    h.refunds = [{ id: "rfnd_1", amount: 90100, status: "processed", notes: { returnId: "ret-a" } }];
    const said = await message(markReturnQc("ret-a", { outcome: "fail", partialPercent: 0, note: NOTE }));
    expect(said).toContain("rfnd_1");
    expect(said).toContain("₹901");
    expect(ret().status).toBe("received");
    expect(h.createRefund).not.toHaveBeenCalled();
  });

  it("sends nothing while Razorpay can't be asked whether it was already refunded", async () => {
    h.razorpayDown = true;
    expect(await message(markReturnQc("ret-a", { outcome: "pass" }))).toMatch(/Try again/);
    expect(h.createRefund).not.toHaveBeenCalled();
    expect(ret().status).toBe("received");
  });

  it("ignores a refund that failed, or that belongs to another item", async () => {
    h.refunds = [
      { id: "rfnd_x", amount: 90100, status: "failed", notes: { returnId: "ret-a" } },
      { id: "rfnd_y", amount: 90100, status: "processed", notes: { returnId: "ret-b" } },
    ];
    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.createRefund).toHaveBeenCalledTimes(1);
  });

  it("pays once when Pass is clicked twice", async () => {
    await markReturnQc("ret-a", { outcome: "pass" });
    await expect(markReturnQc("ret-a", { outcome: "pass" })).rejects.toThrow(/received/);
    expect(h.refunds).toHaveLength(1);
    expect(h.shop.state.stock["variant-of-a"]).toBe(3);
  });
});

describe("an order with a coupon", () => {
  // 1,000 + 1,000 with 400 off: the customer paid 800 for each.
  const twoItems = () => ({
    items: [item("a", 100000), item("b", 100000)],
    stock: { "variant-of-a": 0, "variant-of-b": 0 },
  });

  it("falls back to what was paid, not the list price, when no amount is stored", async () => {
    open({ ...twoItems(), returns: [returnOf("a")] }, { discount: 40000 });
    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.refunds[0].amount).toBe(80000);
  });

  it("won't refund more than was paid when an inspection fails", async () => {
    open({ ...twoItems(), returns: [returnOf("a")] }, { discount: 40000 });
    await message(markReturnQc("ret-a", { outcome: "fail", partialAmountPaise: 80100, note: NOTE }));
    expect(h.createRefund).not.toHaveBeenCalled();
  });

  it("is fully refunded once both items are back, and not before", async () => {
    open(
      {
        ...twoItems(),
        returns: [returnOf("a", { refundAmount: 70100 }), returnOf("b", { refundAmount: 70100 })],
      },
      { discount: 40000 },
    );
    await markReturnQc("ret-a", { outcome: "pass" });
    await webhook(h.refunds[0]);
    expect(h.shop.state.order.paymentStatus).toBe("partially_refunded");

    await markReturnQc("ret-b", { outcome: "pass" });
    await webhook(h.refunds[1]);
    expect(h.shop.state.order.paymentStatus).toBe("refunded");
  });

  it("tells the admin what was paid for each item", async () => {
    open({ ...twoItems(), returns: [returnOf("a", { refundAmount: 70100 })] }, { discount: 40000 });
    const { items } = await getAdminReturns();
    expect(items[0].paidAmount).toBe(80000);
  });
});

describe("a refund sent from the Razorpay dashboard", () => {
  beforeEach(() =>
    open({
      items: [item("a", 100000)],
      returns: [returnOf("a", { refundAmount: 90100 })],
      stock: { "variant-of-a": 0 },
    }),
  );

  it("settles the order once recorded, even though the webhook came first", async () => {
    await webhook({ id: "rfnd_dash", amount: 90100, status: "processed", notes: {} });
    expect(h.shop.state.order.paymentStatus).toBe("partially_refunded");
    await recordReturnRefundedExternally("ret-a", {
      outcome: "pass",
      razorpayRefundId: "rfnd_dash",
      note: "Sent from the Razorpay dashboard",
    });
    expect(h.shop.state.order.paymentStatus).toBe("refunded");
  });

  it("is refused for Cash on Delivery, which has no Razorpay refund", async () => {
    h.shop.state.order.paymentMethod = "cod";
    expect(
      await message(recordReturnRefundedExternally("ret-a", { outcome: "pass", note: "Sent by hand, by UPI" })),
    ).toMatch(/Cash on Delivery/);
    expect(ret().status).toBe("received");
  });

  it("explains an ID that is too long, or already on another return", async () => {
    expect(
      await message(
        recordReturnRefundedExternally("ret-a", { outcome: "pass", razorpayRefundId: "r".repeat(61), note: NOTE }),
      ),
    ).toMatch(/too long/);

    h.shop.state.returns.push(returnOf("a", { id: "ret-other", razorpayRefundId: "rfnd_dash" }));
    expect(
      await message(
        recordReturnRefundedExternally("ret-a", { outcome: "pass", razorpayRefundId: "rfnd_dash", note: NOTE }),
      ),
    ).toMatch(/already recorded/);
  });
});

describe("a Cash on Delivery return", () => {
  beforeEach(() =>
    open(
      {
        items: [item("a", 100000)],
        returns: [returnOf("a", { refundAmount: 90100 })],
        stock: { "variant-of-a": 0 },
      },
      { paymentMethod: "cod", razorpayPaymentId: null, discount: 20000 },
    ),
  );

  it("failing with a partial refund says the money is coming by UPI, not that it went back", async () => {
    await markReturnQc("ret-a", { outcome: "fail", partialAmountPaise: 30000, note: "Marks on\nthe\tcollar" });
    expect(ret().status).toBe("refund_pending");
    expect(h.messages[0].bodyValues.slice(2)).toEqual([
      "Marks on the collar",
      "A refund of ₹300 will be sent to you by UPI.",
    ]);
  });

  it("settles the order only once the UPI refund is confirmed, and only once", async () => {
    ret().refundAmount = 70100;
    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.shop.state.order.paymentStatus).toBe("paid");

    await recordCodRefundSent("ret-a", { reference: "UTR123" });
    expect(h.shop.state.order.paymentStatus).toBe("refunded");
    expect(h.shop.state.creditNotes).toHaveLength(1);
    expect(templates()).toEqual(["refund_processed"]);

    await message(recordCodRefundSent("ret-a", {}));
    expect(h.shop.state.refunds).toHaveLength(1);
    expect(h.shop.state.creditNotes).toHaveLength(1);
  });

  it("explains a reference that is too long, instead of failing for no visible reason", async () => {
    ret().status = "refund_pending";
    expect(await message(recordCodRefundSent("ret-a", { reference: "x".repeat(121) }))).toMatch(/120/);
    expect(ret().status).toBe("refund_pending");
  });
});

describe("approving and rejecting", () => {
  beforeEach(() =>
    open({
      items: [item("a", 100000)],
      returns: [returnOf("a", { status: "requested", refundAmount: 90100 })],
    }),
  );

  it("books one pickup and sends one message for two clicks at once", async () => {
    await Promise.allSettled([updateReturnStatus("ret-a", "approved"), updateReturnStatus("ret-a", "approved")]);
    expect(h.requestReversePickup).toHaveBeenCalledTimes(1);
    expect(templates()).toEqual(["return_approved"]);
    expect(ret().delhiveryReversePickupId).toBe("PICKUP-1");
  });

  it("doesn't book a second pickup when it's moved back and approved again", async () => {
    await updateReturnStatus("ret-a", "approved");
    await updateReturnStatus("ret-a", "requested");
    await updateReturnStatus("ret-a", "approved");
    expect(h.requestReversePickup).toHaveBeenCalledTimes(1);
    expect(templates()).toEqual(["return_approved"]);
  });

  it("does try again when the first booking failed, and says so on the page meanwhile", async () => {
    h.requestReversePickup.mockRejectedValueOnce(new ActionError("Delhivery: not serviceable"));
    await updateReturnStatus("ret-a", "approved");
    expect((await getAdminReturns()).items[0]).toMatchObject({ status: "approved", reversePickupAwb: null });

    await updateReturnStatus("ret-a", "requested");
    await updateReturnStatus("ret-a", "approved");
    expect(ret().delhiveryReversePickupId).toBe("PICKUP-1");
  });

  it("tells the admins when a pickup was booked but its number couldn't be saved", async () => {
    loseNextSave({ delhiveryReversePickupId: "PICKUP-1" });
    await updateReturnStatus("ret-a", "approved");
    expect(h.alerts[0].detail).toContain("PICKUP-1");
  });

  it("tells the customer why in words, and needs a note for 'other'", async () => {
    await message(updateReturnStatus("ret-a", "rejected", { rejectionReason: "other" }));
    await updateReturnStatus("ret-a", "rejected", { rejectionReason: "other", adminNote: "Tag cut\noff" });
    expect(h.messages[0].bodyValues[3]).toBe("Tag cut off");
    expect(ret()).toMatchObject({ status: "rejected", rejectionReason: "other", adminNote: "Tag cut\noff" });
  });
});
