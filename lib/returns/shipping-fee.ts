/**
 * Return-shipping fee held back from a plain return's refund. Single source of
 * truth: the return policy page, the customer's refund preview, the refund
 * amount stored when a return is requested, and the "is this order fully
 * refunded yet?" check all read it from here.
 *
 * Not a "use server" module on purpose — constants and sync helpers can't be
 * exported from one (same reason reject-reasons.ts sits beside this file).
 */

/** ₹99, in paise. Change here and every place above follows. */
export const RETURN_SHIPPING_FEE_PAISE = 9900;

/**
 * What a customer gets back for a returned item, given what they paid for it
 * (after any coupon — see lib/returns/paid-amount.ts, never the list price).
 * Floors at 0: an item cheaper than the fee refunds nothing rather than going
 * negative (a negative refund would reach Razorpay's API as an invalid amount).
 *
 * Applied once, when the return is requested, and stored as returns.refundAmount
 * — every later step (the admin's QC pass, the COD and external-refund
 * reconciliations, the credit note) already refunds the stored refundAmount, so
 * they all pick the net amount up unchanged. Returns requested before this
 * existed keep their stored amount.
 */
export function refundAfterReturnShippingFee(paidPaise: number): number {
  return Math.max(0, paidPaise - RETURN_SHIPPING_FEE_PAISE);
}

/**
 * What a request refunds, for showing and for paying. While it is open that is
 * the amount fixed when it was raised, but never more than was paid: requests on
 * coupon orders used to be stored from the list price. Once settled it is what
 * was really refunded, whatever that was.
 */
export function refundOf(r: {
  status: string;
  refundAmount: number | null;
  paidAmount: number;
}): number | null {
  const open = ["requested", "approved", "picked", "received"].includes(r.status);
  return open && r.refundAmount !== null ? Math.min(r.refundAmount, r.paidAmount) : r.refundAmount;
}

/**
 * How much return-shipping fee a stored return actually has taken off — what
 * every screen and email that itemises the deduction shows. Derived from the
 * stored amounts rather than kept in its own column: the refund stored at
 * request time is what was paid minus the fee, so the fee is the gap. Measured
 * from `paidAmount`, not the list price, so a coupon's discount is never shown
 * as a shipping fee.
 *
 * 0 for anything that isn't a fee: an exchange, a request raised before the
 * fee existed, or a QC fail, whose refundAmount is whatever the admin chose to
 * give back.
 */
export function returnShippingFeeKept(r: {
  type: "return" | "exchange";
  qcOutcome: "pass" | "fail" | null;
  refundAmount: number | null;
  lineTotal: number;
  paidAmount: number;
}): number {
  if (r.type !== "return" || r.qcOutcome === "fail" || r.refundAmount === null) {
    return 0;
  }
  // More than was paid can only be an older request on a coupon order, stored
  // as the list price minus the fee. Its fee is the gap from the list price.
  const base = r.refundAmount > r.paidAmount ? r.lineTotal : r.paidAmount;
  return Math.max(0, base - r.refundAmount);
}

/**
 * Whether an order counts as fully refunded. Compares what has actually been
 * refunded PLUS the return-shipping fees deliberately kept back against what
 * the customer paid for the order's items.
 *
 * Without the fees term, every order whose items were all returned would stay
 * "partially_refunded" for good — each refund is what was paid minus the fee,
 * so the refunded total can never reach the paid total.
 */
export function orderRefundStatus(input: {
  cumulativeRefunded: number;
  retainedReturnFees: number;
  refundableTotal: number;
}): "refunded" | "partially_refunded" {
  return input.cumulativeRefunded + input.retainedReturnFees >= input.refundableTotal
    ? "refunded"
    : "partially_refunded";
}
