import { getRazorpayClient } from "@/lib/razorpay";
import { ActionError } from "@/lib/action-error";

export interface SentRefund {
  id: string;
  amount: number;
}

/** A payment with its refunds listed in it. The library's types leave that out. */
interface PaymentWithRefunds {
  amount_refunded?: number;
  refunds?: {
    items?: { id: string; amount: number | string; status: string; notes?: { returnId?: string } }[];
  };
}

/**
 * Asks for the payment with its refunds in it. Not `payments.fetchMultipleRefund`:
 * Razorpay answers that one 403 "Access is forbidden" on the live account (seen
 * Dec 25, 2026), while this and creating a refund work.
 */
async function listRefunds(paymentId: string) {
  const payment = (await getRazorpayClient().payments.fetch(paymentId, {
    "expand[]": "refunds",
  } as never)) as unknown as PaymentWithRefunds;
  const items = (payment.refunds?.items ?? []).filter((r) => r.status !== "failed");
  // Razorpay's own total must be covered by what it listed. If it isn't, one is
  // missing, and it could be the one that was sent for this return.
  const listed = items.reduce((sum, r) => sum + Number(r.amount), 0);
  if (!payment.refunds?.items || !(listed >= Number(payment.amount_refunded))) {
    throw new Error(`refund list incomplete: ${listed} of ${payment.amount_refunded}`);
  }
  return items;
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
 * or its list is incomplete, this refuses rather than guess.
 */
export async function findSentRefunds(
  paymentId: string,
  returnId: string,
): Promise<{ forReturn: SentRefund | null; unlinked: SentRefund[] }> {
  let items;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    items = await Promise.race([
      listRefunds(paymentId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer in time")), ANSWER_WITHIN_MS);
      }),
    ]);
  } catch (err) {
    console.error(`[returns] couldn't list refunds for payment ${paymentId}:`, err);
    throw new ActionError(
      "Couldn't check with Razorpay whether this was already refunded, so nothing was sent or saved. Try again in a minute.",
    );
  } finally {
    clearTimeout(timer);
  }
  const sent = items.map((r) => ({
    id: r.id,
    amount: Number(r.amount),
    returnId: r.notes?.returnId,
  }));
  const own = sent.find((r) => r.returnId === returnId);
  return {
    forReturn: own ? { id: own.id, amount: own.amount } : null,
    unlinked: sent.filter((r) => !r.returnId).map(({ id, amount }) => ({ id, amount })),
  };
}
