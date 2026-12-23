import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { couponEnd, couponStart } from "@/lib/coupons/dates";

const { coupons, orders } = schema;

// Razorpay's documented minimum chargeable amount for INR orders is ₹1.
const MIN_PAYABLE_AMOUNT_PAISE = 100;

export type CouponPrice =
  | { ok: true; code: string; discount: number }
  | { ok: false; message: string };

/**
 * An order that has used its coupon up: paid for, or a Cash on Delivery order
 * on its way. COD orders only become "paid" on delivery, so counting paid ones
 * alone let one customer place any number of COD orders on a one-use coupon.
 */
const codOnItsWay = and(
  eq(orders.paymentStatus, "cod_pending"),
  notInArray(orders.fulfillmentStatus, ["cancelled", "returned"]),
);
const couponIsSpent = or(
  inArray(orders.paymentStatus, ["paid", "partially_refunded", "refunded"]),
  codOnItsWay,
);

/**
 * What a coupon takes off a bag worth `subtotal`, or why it can't be used.
 *
 * Takes the subtotal instead of reading the bag itself so that checkout prices
 * the coupon on exactly the bag it is about to sell.
 *
 * Two people paying online at the same moment can still both pass a limit here;
 * that is caught when the money arrives (incrementCouponUsage and
 * checkCouponPerCustomerOverage), where it alerts an admin and never blocks a
 * payment. A COD order is final when placed, so checkout asks again inside its
 * own transaction (`exec`).
 */
export async function priceCoupon(
  input: { code: string; subtotal: number; customerId: string | null },
  exec: Pick<typeof db, "select"> = db,
): Promise<CouponPrice> {
  const { subtotal, customerId } = input;
  const [c] = await exec
    .select()
    .from(coupons)
    .where(eq(coupons.code, input.code.trim().toUpperCase()))
    .limit(1);

  if (!c) return { ok: false, message: "Invalid coupon code" };
  if (!c.isActive) return { ok: false, message: "Coupon is not active" };
  const now = new Date();
  const start = couponStart(c.startsAt);
  const end = couponEnd(c.expiresAt);
  if (start && start > now) {
    return { ok: false, message: "Coupon isn't active yet" };
  }
  if (end && end < now) {
    return { ok: false, message: "Coupon has expired" };
  }

  if (c.usageLimit !== null) {
    // usedCount goes up when money arrives; COD orders on their way aren't in it.
    const [onTheWay] = await exec
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(and(eq(orders.couponCode, c.code), codOnItsWay));
    if (c.usedCount + (onTheWay?.count ?? 0) >= c.usageLimit) {
      return { ok: false, message: "Coupon usage limit reached" };
    }
  }

  // A guest has no identity to count against, but nobody can order without
  // signing in, so this always applies by the time an order is placed.
  if (customerId) {
    const [used] = await exec
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(and(eq(orders.customerId, customerId), eq(orders.couponCode, c.code), couponIsSpent));
    if ((used?.count ?? 0) >= c.perCustomerLimit) {
      return { ok: false, message: "You've already used this coupon the maximum number of times" };
    }
  }

  if (subtotal < c.minOrderAmount) {
    return { ok: false, message: `Minimum order amount is ₹${c.minOrderAmount / 100}` };
  }

  const full =
    c.type === "flat" ? Math.min(c.value, subtotal) : Math.round((subtotal * c.value) / 100);
  // Always leave something to pay: a coupon worth the whole bag would make the
  // total zero, which Razorpay can't charge and checkout refuses.
  const discount = Math.max(0, Math.min(full, subtotal - MIN_PAYABLE_AMOUNT_PAISE));
  return { ok: true, code: c.code, discount };
}
