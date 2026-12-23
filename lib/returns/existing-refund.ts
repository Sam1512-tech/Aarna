import { getRazorpayClient } from "@/lib/razorpay";
import { ActionError } from "@/lib/action-error";

export interface SentRefund {
  id: string;
  amount: number;
}

/** Long enough for a slow answer. The caller holds the order's rows locked
 *  meanwhile, so it can't wait for as long as Razorpay likes. */
const ANSWER_WITHIN_MS = 10_000;

/**
 * The refunds Razorpay has already accepted on this payment.
 *
 * `forReturn`: the one markReturnQc sent for this return, or null. It sends the
 * money first and saves second, so if the save fails (or Razorpay's answer never
 * arrives) the refund is real while the return still looks un-inspected, and
 * submitting again would pay the customer twice. Every refund it sends carries
 * the return's id in its notes; this looks for that.
 *
 * `unlinked`: the ones without a return's id, made by hand in the Razorpay
 * dashboard. Any of them may have been for this return.
 *
 * A failed refund paid nothing, so it doesn't count. If Razorpay can't be asked,
 * this refuses rather than guess.
 */
export async function findSentRefunds(
  paymentId: string,
  returnId: string,
): Promise<{ forReturn: SentRefund | null; unlinked: SentRefund[] }> {
  let items;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    ({ items } = await Promise.race([
      getRazorpayClient().payments.fetchMultipleRefund(paymentId, { count: 100 }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer in time")), ANSWER_WITHIN_MS);
      }),
    ]));
  } catch (err) {
    console.error(`[returns] couldn't list refunds for payment ${paymentId}:`, err);
    throw new ActionError(
      "Couldn't check with Razorpay whether this was already refunded, so nothing was sent or saved. Try again in a minute.",
    );
  } finally {
    clearTimeout(timer);
  }
  const sent = items
    .filter((r) => r.status !== "failed")
    .map((r) => ({ id: r.id, amount: Number(r.amount), returnId: r.notes?.returnId }));
  const own = sent.find((r) => r.returnId === returnId);
  return {
    forReturn: own ? { id: own.id, amount: own.amount } : null,
    unlinked: sent.filter((r) => !r.returnId).map(({ id, amount }) => ({ id, amount })),
  };
}
