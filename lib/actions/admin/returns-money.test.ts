/**
 * The admin return actions where money, stock or a real parcel is at stake:
 * inspection, refunds, exchange stock and replacement shipments.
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
  razorpayHangs: false,
  /** Refunded according to the payment's total, but missing from its list. */
  unlistedRefund: 0,
  messages: [] as { templateKey: string; bodyValues: string[] }[],
  alerts: [] as { event: string; detail: string }[],
  createRefund: vi.fn(),
  fetchWaybill: vi.fn(),
  createShipment: vi.fn(),
  /** Any other request to Delhivery. */
  delhivery: vi.fn(),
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
vi.mock("@/lib/delhivery", async (orig) => ({
  ...(await orig<typeof import("@/lib/delhivery")>()),
  fetchWaybill: h.fetchWaybill,
  createShipment: h.createShipment,
}));
vi.mock("@/lib/razorpay", () => ({
  createRefund: h.createRefund,
  razorpayApiErrorDetail: () => null,
  getRazorpayClient: () => ({
    payments: {
      // What Razorpay's live account does with this one.
      fetchMultipleRefund: async () => {
        throw { statusCode: 403, error: { description: "Access is forbidden" } };
      },
      fetch: async (_id: string, params?: Record<string, string>) => {
        if (h.razorpayDown) throw new Error("socket hang up");
        if (h.razorpayHangs) return new Promise(() => undefined);
        const total = h.refunds
          .filter((r) => r.status !== "failed")
          .reduce((sum, r) => sum + r.amount, 0);
        return {
          amount_refunded: total + h.unlistedRefund,
          ...(params?.["expand[]"] === "refunds" ? { refunds: { items: h.refunds } } : {}),
        };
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
import { UNLINKED_REFUND_FOUND } from "@/lib/returns/messages";
import {
  createExchangeShipment,
  getAdminReturns,
  markExchangeShippedManually,
  markReturnQc,
  recordCodRefundSent,
  recordReturnRefundedExternally,
  undoExchangePass,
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
  h.razorpayHangs = false;
  h.unlistedRefund = 0;
  h.messages = [];
  h.alerts = [];
  h.createRefund.mockReset().mockImplementation(async (_pay, amount, notes) => {
    const refund = { id: `rfnd_${h.refunds.length + 1}`, amount, status: "processed", notes };
    h.refunds.push(refund);
    return refund;
  });
  h.delhivery.mockReset();
  vi.stubGlobal("fetch", h.delhivery);
  vi.stubEnv("DELHIVERY_API_TOKEN", "test-token");
  vi.stubEnv("DELHIVERY_PICKUP_NAME", "Studio");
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

/** Fails the next record of a piece coming back into stock, once. */
function loseNextRestock() {
  let armed = true;
  h.shop.failOn = (q) => {
    const hit =
      armed && q.op === "insert" && q.table === "inventory_movements" &&
      (q.values as { reason: string }).reason === "return";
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

  it("isn't saved without its piece going back in stock, and the second try doesn't pay again", async () => {
    loseNextRestock();
    await expect(markReturnQc("ret-a", { outcome: "pass" })).rejects.toThrow();
    expect(ret()).toMatchObject({ status: "received", qcOutcome: null });
    expect(h.shop.state.stock["variant-of-a"]).toBe(2);

    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.createRefund).toHaveBeenCalledTimes(1);
    expect(ret()).toMatchObject({ status: "refunded", razorpayRefundId: "rfnd_1" });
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

  it("sends nothing when Razorpay's list leaves out some of what was refunded", async () => {
    h.unlistedRefund = 50000;
    expect(await message(markReturnQc("ret-a", { outcome: "pass" }))).toMatch(/Try again/);
    expect(h.createRefund).not.toHaveBeenCalled();
    expect(ret().status).toBe("received");
  });

  it("gives up on a Razorpay that never answers, so the order isn't locked for good", async () => {
    vi.useFakeTimers();
    h.razorpayHangs = true;
    const said = message(markReturnQc("ret-a", { outcome: "pass" }));
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    expect(await said).toMatch(/Try again/);
    expect(ret().status).toBe("received");
  });

  it("can't be rejected once the money has gone out", async () => {
    loseNextSave({ status: "refunded" });
    await expect(markReturnQc("ret-a", { outcome: "pass" })).rejects.toThrow();
    await webhook(h.refunds[0]);
    const said = await message(updateReturnStatus("ret-a", "rejected", { rejectionReason: "window_expired" }));
    expect(said).toContain("already been refunded");
    expect(ret().status).toBe("received");
    expect(templates()).toEqual([]);
    expect((await getAdminReturns()).items[0].razorpayRefundId).toBe("rfnd_1");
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

  it.each([
    ["passes", { outcome: "pass" as const }],
    ["fails with everything given back", { outcome: "fail" as const, partialPercent: 100, note: NOTE }],
  ])("an older request, stored from the list price, never refunds more than was paid (%s)", async (_, result) => {
    open({ ...twoItems(), returns: [returnOf("a", { refundAmount: 90100 })] }, { discount: 40000 });
    expect((await getAdminReturns()).items[0].refundAmount).toBe(80000);
    await markReturnQc("ret-a", result);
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
    expect(h.shop.state.stock["variant-of-a"]).toBe(1);
  });

  it("isn't recorded without its piece going back in stock", async () => {
    const record = () =>
      recordReturnRefundedExternally("ret-a", { outcome: "pass", note: "Sent from the Razorpay dashboard" });
    loseNextRestock();
    await expect(record()).rejects.toThrow();
    expect(ret().status).toBe("received");
    await record();
    expect(ret().status).toBe("refunded");
    expect(h.shop.state.stock["variant-of-a"]).toBe(1);
  });

  it("leaves the stock alone when the piece didn't pass", async () => {
    await recordReturnRefundedExternally("ret-a", {
      outcome: "fail",
      refundAmountPaise: 50000,
      note: "Sent from the Razorpay dashboard",
    });
    expect(h.shop.state.stock["variant-of-a"]).toBe(0);
  });

  it("isn't sent a second time without asking first", async () => {
    const dash = { id: "rfnd_dash", amount: 90100, status: "processed", notes: {} };
    h.refunds = [dash];
    const said = await message(markReturnQc("ret-a", { outcome: "pass" }));
    expect(said).toMatch(UNLINKED_REFUND_FOUND);
    expect(said).toContain("₹901 (rfnd_dash)");
    expect(h.createRefund).not.toHaveBeenCalled();
    expect(ret().status).toBe("received");

    // It was for something else on the order.
    await markReturnQc("ret-a", { outcome: "pass", refundAnyway: true });
    expect(h.createRefund).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["it is recorded on another request", { outcome: "pass" as const }, "rfnd_dash", "processed"],
    ["it failed", { outcome: "pass" as const }, null, "failed"],
    ["this result sends no money", { outcome: "fail" as const, partialPercent: 0, note: NOTE }, null, "processed"],
  ])("doesn't get in the way when %s", async (_, result, recordedAs, status) => {
    h.refunds = [{ id: "rfnd_dash", amount: 50000, status, notes: {} }];
    h.shop.state.items.push(item("b", 100000));
    h.shop.state.returns.push(returnOf("b", { status: "refunded", razorpayRefundId: recordedAs }));
    await markReturnQc("ret-a", result);
    expect(ret().status).toBe("refunded");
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

  it("isn't confirmed while the order's cash was never marked as collected", async () => {
    Object.assign(ret(), { status: "refund_pending", refundAmount: 70100 });
    h.shop.state.order.paymentStatus = "cod_pending";
    expect(await message(recordCodRefundSent("ret-a", {}))).toMatch(/mark cash collected/);
    expect(h.shop.state.order.paymentStatus).toBe("cod_pending");
    expect(ret().status).toBe("refund_pending");
    expect(h.shop.state.refunds).toEqual([]);
    expect(h.messages).toEqual([]);
  });

  it("explains a reference that is too long, instead of failing for no visible reason", async () => {
    ret().status = "refund_pending";
    expect(await message(recordCodRefundSent("ret-a", { reference: "x".repeat(121) }))).toMatch(/120/);
    expect(ret().status).toBe("refund_pending");
  });
});

describe("an exchange's replacement stock", () => {
  const exchange = (over = {}) => returnOf("a", { type: "exchange", desiredVariantId: "want", ...over });
  const given = (quantity: number, want: number, over = {}) =>
    open({
      items: [item("a", 100000, quantity)],
      returns: [exchange(over)],
      stock: { "variant-of-a": 0, want },
    });
  const PASSED = { status: "refunded", qcOutcome: "pass" as const };

  it("is put aside in full when the inspection passes, and not taken again when it ships", async () => {
    given(2, 3);
    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.shop.state.stock).toEqual({ "variant-of-a": 2, want: 1 });
    expect((await getAdminReturns()).items[0].replacementReserved).toBe(true);

    await createExchangeShipment("ret-a");
    expect(h.shop.state.stock.want).toBe(1);
    expect(ret()).toMatchObject({ status: "exchange_shipped", outboundAwb: "AWB-1" });
  });

  it("locks both sizes in the usual order first, so two opposite exchanges can't block each other", async () => {
    given(1, 1);
    await markReturnQc("ret-a", { outcome: "pass" });
    const [first, ...rest] = h.shop.queries.filter((q) => q.table === "product_variants");
    expect(first).toMatchObject({ op: "select", forUpdate: true, orderBy: ['"product_variants"."id" asc'] });
    expect(first.where).toContain("'want'");
    expect(first.where).toContain("'variant-of-a'");
    expect(first.tx).not.toBeNull();
    expect(rest.every((q) => q.tx === first.tx)).toBe(true);
  });

  it("is not taken when the returned piece can't be put back", async () => {
    given(1, 1);
    loseNextRestock();
    await expect(markReturnQc("ret-a", { outcome: "pass" })).rejects.toThrow();
    expect(h.shop.state.stock).toEqual({ "variant-of-a": 0, want: 1 });
    expect(ret().status).toBe("received");
  });

  it("isn't taken again when it's recorded as sent by hand", async () => {
    given(1, 1);
    await markReturnQc("ret-a", { outcome: "pass" });
    await markExchangeShippedManually("ret-a", { carrier: "Porter" });
    expect(h.shop.state.stock.want).toBe(0);
    expect(ret().outboundAwb).toBe("MANUAL:Porter");
  });

  it("refuses the pass, taking nothing, when there isn't enough for the whole quantity", async () => {
    given(2, 1);
    expect(await message(markReturnQc("ret-a", { outcome: "pass" }))).toMatch(/needs 2/);
    expect(h.shop.state.stock).toEqual({ "variant-of-a": 0, want: 1 });
    expect(h.shop.state.movements).toEqual([]);
    expect(ret().status).toBe("received");
  });

  it("refuses the pass when no replacement was picked", async () => {
    given(1, 1, { desiredVariantId: null });
    expect(await message(markReturnQc("ret-a", { outcome: "pass" }))).toMatch(/No replacement/);
  });

  it("is still taken at shipping for an exchange that passed before stock was put aside", async () => {
    given(2, 3, PASSED);
    expect((await getAdminReturns()).items[0].replacementReserved).toBe(false);
    await createExchangeShipment("ret-a");
    expect(h.shop.state.stock.want).toBe(1);

    given(2, 3, PASSED);
    await markExchangeShippedManually("ret-a", { carrier: "Porter" });
    expect(h.shop.state.stock.want).toBe(1);
  });

  it("isn't mistaken for the order's own sale of the same piece", async () => {
    given(1, 3, PASSED);
    h.shop.state.movements = [
      { variantId: "want", delta: -1, reason: "sale", referenceId: "AARNA-000123" },
    ];
    await createExchangeShipment("ret-a");
    expect(h.shop.state.stock.want).toBe(2);
  });

  it("books nothing when an older pass has since sold out", async () => {
    given(1, 0, PASSED);
    expect(await message(createExchangeShipment("ret-a"))).toMatch(/enough stock/);
    expect(h.createShipment).not.toHaveBeenCalled();
    expect(ret().outboundAwb).toBeNull();
  });

  it("is taken once across a refused booking and a second try", async () => {
    given(1, 2, PASSED);
    h.createShipment.mockRejectedValueOnce(new ActionError("Delhivery: bad pincode"));
    expect(await message(createExchangeShipment("ret-a"))).toMatch(/bad pincode/);
    expect(ret().outboundAwb).toBeNull();
    await createExchangeShipment("ret-a");
    expect(h.shop.state.stock.want).toBe(1);
    expect(h.shop.state.movements).toHaveLength(1);
  });
});

describe("undoing the approval of an exchange", () => {
  const passed = async (order: Record<string, unknown> = {}) => {
    open(
      {
        items: [item("a", 100000, 2)],
        returns: [returnOf("a", { type: "exchange", desiredVariantId: "want", refundAmount: 200000 })],
        stock: { "variant-of-a": 0, want: 3 },
      },
      order,
    );
    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.shop.state.stock).toEqual({ "variant-of-a": 2, want: 1 });
  };

  it("puts the whole replacement back on sale and reopens the request, telling nobody", async () => {
    await passed({ discount: 40000 });
    await undoExchangePass("ret-a");

    expect(h.shop.state.stock).toEqual({ "variant-of-a": 2, want: 3 });
    // 0 since the pass; now what was paid after the coupon, so a refund can be given.
    expect(ret()).toMatchObject({ status: "received", qcOutcome: null, resolvedAt: null, refundAmount: 160000 });
    expect((await getAdminReturns()).items[0]).toMatchObject({ replacementReserved: false, passUndone: true });
    expect(h.messages).toEqual([]);
    expect(h.createRefund).not.toHaveBeenCalled();
  });

  it("then lets it fail with a refund", async () => {
    await passed();
    await undoExchangePass("ret-a");
    await markReturnQc("ret-a", { outcome: "fail", partialPercent: 100, note: NOTE });
    expect(h.refunds.map((r) => r.amount)).toEqual([200000]);
    expect(h.shop.state.stock).toEqual({ "variant-of-a": 2, want: 3 });
  });

  it("then lets it pass again: the replacement is held again, the returned piece not added twice", async () => {
    await passed();
    await undoExchangePass("ret-a");
    await markReturnQc("ret-a", { outcome: "pass" });
    expect(h.shop.state.stock).toEqual({ "variant-of-a": 2, want: 1 });
    expect((await getAdminReturns()).items[0]).toMatchObject({ replacementReserved: true, passUndone: false });

    await createExchangeShipment("ret-a");
    expect(h.shop.state.stock.want).toBe(1);
  });

  it("gives the stock back once for two clicks at once", async () => {
    await passed();
    const results = await Promise.allSettled([undoExchangePass("ret-a"), undoExchangePass("ret-a")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(h.shop.state.stock.want).toBe(3);
  });

  it("reads the request with a lock, and changes it and the stock in one transaction", async () => {
    await passed();
    const before = h.shop.queries.length;
    await undoExchangePass("ret-a");
    const mine = h.shop.queries.slice(before);
    expect(mine[0]).toMatchObject({ op: "select", table: "returns", forUpdate: true });
    expect(mine[0].tx).not.toBeNull();
    expect(mine.every((q) => q.tx === mine[0].tx)).toBe(true);
  });

  it.each([
    ["one that was sent", { outboundAwb: "MANUAL:Porter" }, /already sent/],
    ["one whose booking never finished saving", { outboundAwb: "PENDING" }, /already sent or/],
    ["one that failed", { qcOutcome: "fail" as const }, /that passed/],
    ["one still waiting for inspection", { status: "received", qcOutcome: null }, /that passed/],
    ["a return", { type: "return" as const }, /Only an exchange/],
  ])("is refused for %s", async (_name, over, text) => {
    await passed();
    Object.assign(ret(), over);
    expect(await message(undoExchangePass("ret-a"))).toMatch(text);
    expect(h.shop.state.stock.want).toBe(1);
  });

  it("is refused when nothing was put aside, so the returned piece can't be added twice", async () => {
    await passed();
    h.shop.state.movements = [];
    expect(await message(undoExchangePass("ret-a"))).toMatch(/nothing to undo/);
    expect(ret().status).toBe("refunded");
  });
});

describe("shipping a replacement", () => {
  const given = (over = {}) =>
    open({
      items: [item("a", 100000)],
      returns: [
        returnOf("a", {
          type: "exchange", desiredVariantId: "want", status: "refunded", qcOutcome: "pass", ...over,
        }),
      ],
      stock: { want: 5 },
    });

  it("is refused for an exchange that failed inspection, on both buttons", async () => {
    given({ qcOutcome: "fail" });
    expect(await message(createExchangeShipment("ret-a"))).toMatch(/failed inspection/);
    expect(await message(markExchangeShippedManually("ret-a", { carrier: "Porter" }))).toMatch(
      /failed inspection/,
    );
    expect(h.createShipment).not.toHaveBeenCalled();
    expect(h.shop.state.stock.want).toBe(5);
  });

  it("books one parcel for two clicks at once", async () => {
    given();
    const results = await Promise.allSettled([createExchangeShipment("ret-a"), createExchangeShipment("ret-a")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(h.createShipment).toHaveBeenCalledTimes(1);
  });

  it("never loses a booked waybill: the admin gets the number and a retry books nothing", async () => {
    given();
    loseNextSave({ status: "exchange_shipped" });
    expect(await message(createExchangeShipment("ret-a"))).toContain("AWB-1");
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0].detail).toContain("AWB-1");
    expect(ret().outboundAwb).toBe("PENDING");
    expect(templates()).toEqual([]);

    expect(await message(createExchangeShipment("ret-a"))).toMatch(/never finished saving/);
    await message(markExchangeShippedManually("ret-a", { carrier: "Porter" }));
    expect(h.createShipment).toHaveBeenCalledTimes(1);
  });

  it("explains a courier and reference that are too long to save", async () => {
    given();
    const input = { carrier: "Porter", trackingReference: "9".repeat(50) };
    expect(await message(markExchangeShippedManually("ret-a", input))).toMatch(/53 characters/);
    expect(ret().status).toBe("refunded");
  });
});

describe("approving and rejecting", () => {
  beforeEach(() =>
    open({
      items: [item("a", 100000)],
      returns: [returnOf("a", { status: "requested", refundAmount: 90100 })],
    }),
  );

  it("sends one message for two clicks at once", async () => {
    await Promise.allSettled([updateReturnStatus("ret-a", "approved"), updateReturnStatus("ret-a", "approved")]);
    expect(templates()).toEqual(["return_approved"]);
  });

  it("asks Delhivery for nothing: the pickup is booked in its panel, and two would send two couriers", async () => {
    await updateReturnStatus("ret-a", "approved");
    for (const call of [h.delhivery, h.fetchWaybill, h.createShipment]) expect(call).not.toHaveBeenCalled();
    expect((await getAdminReturns()).items[0]).toMatchObject({ status: "approved", reversePickupAwb: null });
  });

  it("doesn't message the customer again when a pickup is booked and it's approved a second time", async () => {
    await updateReturnStatus("ret-a", "approved");
    ret().delhiveryReversePickupId = "PICKUP-1"; // syncReturnPickups found it
    await updateReturnStatus("ret-a", "requested");
    await updateReturnStatus("ret-a", "approved");
    expect(templates()).toEqual(["return_approved"]);
  });

  it("tells the customer why in words, and needs a note for 'other'", async () => {
    await message(updateReturnStatus("ret-a", "rejected", { rejectionReason: "other" }));
    await updateReturnStatus("ret-a", "rejected", { rejectionReason: "other", adminNote: "Tag cut\noff" });
    expect(h.messages[0].bodyValues[3]).toBe("Tag cut off");
    expect(ret()).toMatchObject({ status: "rejected", rejectionReason: "other", adminNote: "Tag cut\noff" });
  });
});
