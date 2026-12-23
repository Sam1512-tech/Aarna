import { getRazorpayClient } from "@/lib/razorpay";
import { ActionError } from "@/lib/action-error";

/**
 * A refund Razorpay has already accepted for this return, or null.
 *
 * markReturnQc sends the money first and saves second, so if the save fails (or
 * Razorpay's answer never arrives) the refund is real while the return still
 * looks un-inspected. Submitting again would pay the customer twice. Every
 * refund markReturnQc sends carries the return's id in its notes; this looks
 * for that. A failed refund paid nothing, so it doesn't count.
 *
 * If Razorpay can't be asked, this refuses rather than guess.
 */
export async function findRefundForReturn(
  paymentId: string,
  returnId: string,
): Promise<{ id: string; amount: number } | null> {
  let items;
  try {
    ({ items } = await getRazorpayClient().payments.fetchMultipleRefund(paymentId, {
      count: 100,
    }));
  } catch (err) {
    console.error(`[returns] couldn't list refunds for payment ${paymentId}:`, err);
    throw new ActionError(
      "Couldn't check with Razorpay whether this was already refunded, so nothing was sent or saved. Try again in a minute.",
    );
  }
  const match = items.find((r) => r.status !== "failed" && r.notes?.returnId === returnId);
  return match ? { id: match.id, amount: Number(match.amount) } : null;
}
