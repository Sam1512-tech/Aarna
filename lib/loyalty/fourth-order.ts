/**
 * "A customer's 4th order" — the milestone Arpitha rewards with a free coupon
 * (decided Dec 20, 2026). This file is the single home of the RULE; the SQL
 * that applies it lives in lib/db/queries/loyalty.ts and must stay in step
 * (each points at the other).
 *
 * What counts as an order (client decision):
 *   - prepaid: once paid                      → payment_status paid / partially_refunded
 *   - COD:     only once it was delivered     → a COD order only becomes "paid"
 *                                               on delivery (cash collected)
 *   - never:   cancelled, returned (RTO), fully refunded, failed, unpaid
 *
 * A customer's orders are ranked in the order they started to count; the one
 * ranked 4th is "the 4th order". Only the 4th — not the 8th, 12th…
 *
 * No coupon is ever issued automatically: this only tells the admins.
 */

/** Which order earns the coupon. */
export const FOURTH_ORDER_RANK = 4;

/**
 * "Start from now" (client decision): a 4th order only counts as a milestone
 * if it started counting on or after this instant, so customers who were
 * already past their 4th before the feature existed get no badge and no
 * alert. 20 Dec 2026, 00:00 IST.
 */
export const FOURTH_ORDER_PROGRAMME_START = new Date("2026-12-20T00:00:00+05:30");

/** Payment statuses that count towards the total (the SQL mirrors these). */
export const COUNTED_PAYMENT_STATUSES = ["paid", "partially_refunded"] as const;

/** Fulfillment statuses that make an otherwise-paid order NOT count. */
export const UNCOUNTED_FULFILLMENT_STATUSES = ["cancelled", "returned"] as const;

/**
 * True when an order that is ranked `rank` among its customer's counted
 * orders, and started counting at `qualifiedAt`, is a milestone worth
 * telling the admins about.
 */
export function isFourthOrderMilestone(
  rank: number,
  qualifiedAt: Date | string | null | undefined,
): boolean {
  if (rank !== FOURTH_ORDER_RANK) return false;
  if (!qualifiedAt) return false;
  const when = qualifiedAt instanceof Date ? qualifiedAt : new Date(qualifiedAt);
  if (Number.isNaN(when.getTime())) return false;
  return when.getTime() >= FOURTH_ORDER_PROGRAMME_START.getTime();
}

/** Customers-page filter values (parsed from the URL, never trusted). */
export const CUSTOMER_FILTERS = ["ordered", "one-away", "reached"] as const;
export type CustomerFilter = (typeof CUSTOMER_FILTERS)[number];

export function parseCustomerFilter(value: string | undefined): CustomerFilter {
  return (CUSTOMER_FILTERS as readonly string[]).includes(value ?? "")
    ? (value as CustomerFilter)
    : "ordered";
}
