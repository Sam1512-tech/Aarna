/**
 * What a customer can ask for, and what they're told about it, on the real
 * actions against a small in-memory shop: the refund they're promised is based
 * on what they paid, and the admin's internal notes never reach them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionError, actionErrorMessage } from "@/lib/action-error";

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
vi.mock("@/lib/actions/auth", () => ({ getCurrentCustomer: async () => ({ id: "cust-1" }) }));
vi.mock("@/lib/whatsapp/notify", () => ({
  notifyWhatsApp: async () => undefined,
  firstNameFromAddress: () => "Priya",
}));

import { createReturnsShop, item, returnOf } from "@/lib/test-utils/fake-returns-shop";
import { getMyReturns, getReturnableItems, requestReturn, type ReturnRequestInput } from "./account";

const ask = (over: Partial<ReturnRequestInput> = {}) =>
  requestReturn({
    orderItemId: "a",
    reason: "The fit is too loose for me",
    reasonCategory: "size_fit",
    type: "return",
    ...over,
  });
const refused = async (promise: Promise<unknown>) => {
  const err = await promise.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ActionError);
  expect(h.shop.state.returns).toEqual([]);
  return actionErrorMessage(err, "");
};

// 1,000 + 1,000 with 400 off: 800 paid for each.
beforeEach(() => {
  h.shop = createReturnsShop({
    items: [item("a", 100000), item("b", 100000)],
    stock: { "variant-of-a": 1, want: 2 },
  });
  h.shop.state.order.discount = 40000;
});

describe("asking for a return", () => {
  it("promises what was paid less ₹99, the same figure the form showed", async () => {
    const [shown] = await getReturnableItems();
    expect(shown.paidAmount).toBe(80000);
    expect((await ask()).refundAmount).toBe(80000 - 9900);
  });

  it("still starts from the full price when there was no coupon", async () => {
    h.shop.state.order.discount = 0;
    expect((await ask()).refundAmount).toBe(100000 - 9900);
  });

  it("caps what a failed exchange could refund at what was paid", async () => {
    const created = await ask({ type: "exchange", desiredVariantId: "want" });
    expect(created.refundAmount).toBe(80000);
  });

  it("explains a reason that is too long, instead of failing for no visible reason", async () => {
    expect(await refused(ask({ reason: "x".repeat(201) }))).toMatch(/200 characters/);
    await refused(ask({ reason: "   " }));
    await ask({ reason: "x".repeat(200) });
    expect(h.shop.state.returns[0].reason).toHaveLength(200);
  });

  it("refuses an email address as a UPI ID, and takes a blank one", async () => {
    expect(await refused(ask({ upiId: "priya@gmail.com" }))).toMatch(/UPI ID/);
    await ask({ upiId: "  " });
    expect(h.shop.state.returns[0].refundUpiId).toBeNull();
  });

  it("saves a good UPI ID without the spaces around it", async () => {
    await ask({ upiId: " priya@okhdfcbank " });
    expect(h.shop.state.returns[0].refundUpiId).toBe("priya@okhdfcbank");
  });

  it("refuses an exchange with nothing picked to send instead", async () => {
    expect(await refused(ask({ type: "exchange" }))).toMatch(/Pick the size/);
  });
});

describe("the customer's own list of requests", () => {
  it("shares the admin's note only when a request was turned down", async () => {
    const raised = new Date("2026-12-28T06:00:00Z");
    h.shop.state.returns = [
      returnOf("a", { status: "rejected", rejectionReason: "other", adminNote: "The tag was cut off", createdAt: raised }),
      returnOf("b", { status: "refunded", qcOutcome: "pass", adminNote: "Refunded from the dashboard", createdAt: raised }),
    ];
    const rows = await getMyReturns();
    expect(rows.map((r) => r.adminNote)).toEqual(["The tag was cut off", null]);
    expect(JSON.stringify(rows)).not.toContain("dashboard");
  });

  it("says why a Cash on Delivery piece failed before the UPI refund is sent, not after", async () => {
    h.shop.state.returns = [
      returnOf("a", { status: "refund_pending", qcOutcome: "fail", adminNote: "Marks on the collar", refundAmount: 30000, resolvedAt: null, createdAt: new Date("2026-12-28T06:00:00Z") }),
    ];
    expect((await getMyReturns())[0].adminNote).toBe("Marks on the collar");
  });

  it("says what was paid for the item, so the fee shown is ₹99 and not the coupon", async () => {
    h.shop.state.returns = [returnOf("a", { refundAmount: 70100 })];
    expect((await getMyReturns())[0].paidAmount).toBe(80000);
  });
});
