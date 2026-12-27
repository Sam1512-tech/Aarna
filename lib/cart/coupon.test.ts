/**
 * What a coupon is worth and who may use it. The database is a fake that answers
 * by table; the WHERE clauses it is asked with are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeQuery } from "@/lib/test-utils/fake-db";

vi.mock("@/lib/db", async () => ({ db: {}, schema: await import("@/lib/db/schema") }));

import { priceCoupon } from "./coupon";

const COUPON = {
  code: "WELCOME",
  type: "percent",
  value: 10,
  isActive: true,
  startsAt: null as Date | null,
  expiresAt: null as Date | null,
  usageLimit: null as number | null,
  usedCount: 0,
  perCustomerLimit: 1,
  minOrderAmount: 0,
};

let coupon: typeof COUPON | null;
/** Orders the customer has already placed with this coupon / everybody's COD ones on their way. */
let mine: number;
let codOnTheWay: number;
let asked: FakeQuery[];

function price(over: Partial<Parameters<typeof priceCoupon>[0]> = {}) {
  const fake = createFakeDb((q) => {
    if (q.table === "coupons") return coupon ? [coupon] : [];
    return [{ count: q.where.includes("customer_id") ? mine : codOnTheWay }];
  });
  asked = fake.queries;
  return priceCoupon(
    { code: " welcome ", subtotal: 200000, customerId: "cust-1", ...over },
    fake.db as unknown as Parameters<typeof priceCoupon>[1],
  );
}

beforeEach(() => {
  coupon = { ...COUPON };
  mine = 0;
  codOnTheWay = 0;
});

describe("priceCoupon", () => {
  it("takes a percentage off the bag it was given, and answers with the stored spelling of the code", async () => {
    expect(await price()).toEqual({ ok: true, code: "WELCOME", discount: 20000 });
    expect(asked[0].where).toContain("'WELCOME'");
  });

  it("never makes a bag free: at least ₹1 stays payable", async () => {
    coupon = { ...COUPON, value: 100 };
    expect(await price()).toMatchObject({ discount: 199900 });
    coupon = { ...COUPON, type: "flat", value: 500000 };
    expect(await price()).toMatchObject({ discount: 199900 });
  });

  it("a one-use coupon can't be used again while a Cash on Delivery order with it is on its way", async () => {
    mine = 1;
    expect(await price()).toEqual({
      ok: false,
      message: "You've already used this coupon the maximum number of times",
    });
    const own = asked.find((q) => q.where.includes("customer_id"))!;
    expect(own.where).toContain("'cod_pending'");
    expect(own.where).toMatch(/not in \('cancelled', 'returned'\)/);
    expect(own.where).toContain("'paid', 'partially_refunded', 'refunded'");
  });

  it("COD orders on their way count towards the site-wide limit too", async () => {
    coupon = { ...COUPON, usageLimit: 5, usedCount: 3 };
    codOnTheWay = 1;
    expect(await price()).toMatchObject({ ok: true });
    codOnTheWay = 2;
    expect(await price()).toEqual({ ok: false, message: "Coupon usage limit reached" });
    const everyone = asked.find((q) => q.table === "orders")!;
    expect(everyone.where).toContain("'cod_pending'");
    // Prepaid ones and delivered paid ones are already in usedCount — counting
    // them here would double them. One paid before delivery isn't yet.
    expect(everyone.where).toContain(`"orders"."payment_method" = 'cod'`);
    expect(everyone.where).toContain(`"orders"."payment_status" = 'paid' and "orders"."fulfillment_status" <> 'delivered'`);
  });

  it("a guest isn't counted against anyone", async () => {
    mine = 99;
    expect(await price({ customerId: null })).toMatchObject({ ok: true });
  });

  describe("on its last day", () => {
    afterEach(() => void vi.useRealTimers());

    // How the old admin form saved "expires on 31 December": midnight UTC.
    const lastDay = new Date("2026-12-31T00:00:00.000Z");

    it.each([
      ["the evening before the day it starts", "2026-12-30T18:29:00Z", "Coupon isn't active yet"],
      ["just after midnight in India", "2026-12-30T18:31:00Z", null],
      ["the last minute of the day in India", "2026-12-31T18:29:00Z", null],
      ["just after that day ends in India", "2026-12-31T18:31:00Z", "Coupon has expired"],
    ])("%s", async (_, now, refusal) => {
      vi.useFakeTimers({ now: new Date(now) });
      coupon = { ...COUPON, startsAt: lastDay, expiresAt: lastDay };
      expect(await price()).toMatchObject(refusal ? { ok: false, message: refusal } : { ok: true });
    });
  });

  it("refuses an unknown, switched-off or too-small-bag coupon", async () => {
    coupon = null;
    expect(await price()).toMatchObject({ ok: false, message: "Invalid coupon code" });
    coupon = { ...COUPON, isActive: false };
    expect(await price()).toMatchObject({ ok: false, message: "Coupon is not active" });
    coupon = { ...COUPON, minOrderAmount: 250000 };
    expect(await price()).toMatchObject({ ok: false, message: "Minimum order amount is ₹2500" });
  });
});
