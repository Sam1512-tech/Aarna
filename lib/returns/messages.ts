/**
 * Which customer messages a return request may send, and what they say, once
 * the request is an exchange rather than a return.
 *
 * Why this exists: the WhatsApp templates the return flow uses were written
 * with a *return* in mind. `return_received` in particular is fixed text
 * approved by Meta — "we've received your return… your refund of ₹X will be
 * initiated shortly" — so sending it for an exchange told a customer who asked
 * for a swap that a refund was coming. These decisions live here, as plain
 * functions, so the exchange/return split is in one tested place instead of
 * being re-derived (or forgotten) at each send site in
 * lib/actions/admin/returns.ts.
 *
 * Plain module (no "use server"): the actions import it, and so do the tests.
 */

import type { WhatsappTemplateKey } from "@/lib/whatsapp";

export type ReturnKind = "return" | "exchange";

/**
 * The "we've received your item" WhatsApp for a request that has just reached
 * "received" — a different approved template for each kind of request.
 *
 *  - A return gets `return_received`, which tells the customer their refund
 *    (`refundText`, ₹ amount without the symbol) will be initiated shortly.
 *  - An exchange gets `exchange_received`, which says nothing about money — the
 *    customer asked for a swap. Sending `return_received` here is the bug this
 *    module exists to prevent: its Meta-approved text is fixed and promises a
 *    refund.
 *
 * Returns the template and its ordered body variables, ready for
 * `notifyWhatsApp`.
 */
export function receivedMessage(
  type: ReturnKind,
  v: { firstName: string; orderNumber: string; refundText: string },
): { templateKey: Extract<WhatsappTemplateKey, "return_received" | "exchange_received">; bodyValues: string[] } {
  if (type === "exchange") {
    return { templateKey: "exchange_received", bodyValues: [v.firstName, v.orderNumber] };
  }
  return {
    templateKey: "return_received",
    bodyValues: [v.firstName, v.orderNumber, v.refundText],
  };
}

/**
 * The outcome sentence that fills `{{4}}` of the `return_qc_failed` template
 * when an item fails inspection.
 *
 * `rupeesText` is the refund amount already formatted for display (no ₹
 * symbol), and `refundPaise` is the same amount in paise — only used to decide
 * whether any money is moving at all.
 *
 *  - A return keeps its existing wording exactly.
 *  - An exchange never talks about a refund unless one is genuinely being
 *    issued (the admin chose a partial refund when failing it). The customer
 *    asked for a replacement, so "no refund could be issued" would be a
 *    non-sequitur; the true statement is that the exchange can't go ahead.
 *    When money *is* moving the wording avoids "to your original payment
 *    method", because a COD exchange's refund is a manual UPI transfer.
 */
export function qcFailedOutcomeLine(
  type: ReturnKind,
  refundPaise: number,
  rupeesText: string,
): string {
  const refunding = refundPaise > 0;
  if (type === "exchange") {
    return refunding
      ? `We're unable to go ahead with the exchange for this item, so a refund of ₹${rupeesText} is on its way to you.`
      : "We're unable to go ahead with the exchange for this item.";
  }
  return refunding
    ? `A refund of ₹${rupeesText} has been processed to your original payment method.`
    : "No refund could be issued for this item.";
}
