import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  unpaid: [] as Array<{
    id: string;
    orderNumber: string;
    razorpayOrderId: string | null;
    createdAt: Date;
    paymentStatus: "pending" | "failed";
  }>,
  /** What Razorpay says per order: true = a payment is under way or done. */
  live: {} as Record<string, boolean | "error" | "hang">,
  released: [] as string[],
}));

vi.mock("@/lib/db/queries/orders", () => ({
  getUnpaidOnlineOrders: async () => h.unpaid,
  releaseOrderHold: async (id: string) => {
    h.released.push(id);
    return true;
  },
}));
vi.mock("@/lib/razorpay", () => ({
  hasLivePayment: async (id: string) => {
    const answer = h.live[id];
    if (answer === "error") throw new Error("Razorpay is down");
    if (answer === "hang") return new Promise(() => undefined);
    return answer;
  },
}));

import { mayStillBePaid, releaseAbandonedCheckouts } from "./abandoned-checkouts";

const order = (n: number, over: Partial<(typeof h.unpaid)[number]> = {}) => ({
  id: `id-${n}`,
  orderNumber: `AARNA-${n}`,
  razorpayOrderId: `rzp-${n}`,
  createdAt: new Date(),
  paymentStatus: "pending" as const,
  ...over,
});

beforeEach(() => {
  h.unpaid = [];
  h.live = {};
  h.released = [];
  vi.useRealTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("releaseAbandonedCheckouts", () => {
  it("gives back only what nobody is paying for", async () => {
    h.unpaid = [order(1), order(2), order(3)];
    h.live = { "rzp-1": false, "rzp-2": true, "rzp-3": "error" };
    expect(await releaseAbandonedCheckouts("cust")).toEqual({
      released: 1,
      paymentUnderWay: true,
      stillHolding: true,
    });
    expect(h.released).toEqual(["id-1"]);
  });

  it("says no payment is under way when Razorpay is clear about all of them", async () => {
    h.unpaid = [order(1), order(2)];
    h.live = { "rzp-1": false, "rzp-2": false };
    expect(await releaseAbandonedCheckouts("cust")).toMatchObject({ released: 2, paymentUnderWay: false });
  });

  it("still warns when the hold ran out while a payment was under way, and gives nothing back twice", async () => {
    h.unpaid = [order(1, { paymentStatus: "failed" }), order(2, { paymentStatus: "failed" })];
    h.live = { "rzp-1": true, "rzp-2": false };
    expect(await releaseAbandonedCheckouts("cust")).toEqual({
      released: 0,
      paymentUnderWay: true,
      stillHolding: false,
    });
    expect(h.released).toEqual([]);
  });

  it("touches just the one order when asked to", async () => {
    h.unpaid = [order(1), order(2)];
    h.live = { "rzp-1": false, "rzp-2": false };
    await releaseAbandonedCheckouts("cust", "AARNA-2");
    expect(h.released).toEqual(["id-2"]);
  });

  it("leaves an order that is still being set up, and clears one that never was", async () => {
    h.unpaid = [
      order(1, { razorpayOrderId: null }),
      order(2, { razorpayOrderId: null, createdAt: new Date(Date.now() - 5 * 60 * 1000) }),
    ];
    expect(await releaseAbandonedCheckouts("cust")).toMatchObject({ released: 1, paymentUnderWay: false });
    expect(h.released).toEqual(["id-2"]);
  });
});

describe("mayStillBePaid", () => {
  it("only a clear answer from Razorpay is a no", async () => {
    h.live = { yes: true, no: false, down: "error" };
    expect(await mayStillBePaid("yes")).toBe(true);
    expect(await mayStillBePaid("no")).toBe(false);
    expect(await mayStillBePaid("down")).toBe(true);
  });

  it("doesn't wait for ever", async () => {
    vi.useFakeTimers();
    h.live = { slow: "hang" };
    const asked = mayStillBePaid("slow");
    await vi.advanceTimersByTimeAsync(4000);
    expect(await asked).toBe(true);
  });
});
