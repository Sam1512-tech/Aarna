/**
 * Which customer messages a return request may send, and what they say, once
 * the request is an exchange rather than a return.
 *
 * Why this exists: the WhatsApp templates the return flow uses were written
 * with a *return* in mind. `return_received` in particular is fixed text
 * approved by Meta — "we've received your return… your refund of ₹X will be
 * initiated shortly" — so sending it for an exchange told a customer who asked
 * for a swap that a refund was coming. These two decisions live here, as plain
 * functions, so the exchange/return split is in one tested place instead of
 * being re-derived (or forgotten) at each send site in
 * lib/actions/admin/returns.ts.
 *
 * Plain module (no "use server"): the actions import it, and so do the tests.
 */

export type ReturnKind = "return" | "exchange";

/**
 * Whether the "we've received your item" WhatsApp should go out when a request
 * reaches "received".
 *
 * Returns only. The one approved template for this moment (`return_received`)
 * promises a refund in its fixed text, which is wrong for an exchange. An
 * exchange gets no message at this step until a template written for exchanges
 * exists — see docs/whatsapp-templates.md.
 */
export function shouldSendReturnReceivedMessage(type: ReturnKind): boolean {
  return type !== "exchange";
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
