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
import { REJECT_REASONS } from "@/lib/returns/reject-reasons";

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
 * WhatsApp rejects a body variable that contains a newline, a tab or a run of
 * more than four spaces, and a free-text value an admin typed can contain any
 * of them (a pasted tracking line, say). Collapses all whitespace to single
 * spaces, trims, and caps the length so one odd value can't make the whole
 * message fail to send.
 */
export function cleanTemplateVariable(text: string, maxLength = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 1).trimEnd()}…` : flat;
}

/** Long enough for the longest note the admin forms accept (400) plus a reason. */
export const NOTE_VARIABLE_MAX = 450;

/**
 * How markReturnQc starts its refusal when Razorpay shows a refund it can't tie
 * to any request. The inspection panel recognises it: the admin has now been
 * told, so pressing Confirm again is their answer.
 */
export const UNLINKED_REFUND_FOUND =
  "Razorpay already shows a refund on this order that isn't linked to any request";

/** The reason a request was turned down, in words for the customer. Null for
 *  "other" (the admin's note is the reason) and for a code we don't know. */
export function rejectionReasonText(reason: string | null | undefined): string | null {
  if (!reason || reason === "other") return null;
  return REJECT_REASONS.find((r) => r.value === reason)?.label ?? null;
}

/** The reason line of the `return_rejected` WhatsApp: the reason, plus any note. */
export function rejectionMessageText(
  reason: string | null | undefined,
  note: string | null | undefined,
): string {
  const text = [rejectionReasonText(reason), note?.trim()].filter(Boolean).join(" — ");
  return cleanTemplateVariable(text || "Not eligible for return", NOTE_VARIABLE_MAX);
}

// For requests raised before this, no page showed a customer these notes, and
// they were written that way: "failed" was how an amount got corrected
// ("customer had used a coupon"). Goes by when the request was raised, which
// never changes, not by when it was settled: a COD refund settles days after the
// inspection the note is about.
const NOTES_SHOWN_FROM = new Date("2026-12-26T00:00:00+05:30");

/**
 * The admin's note, but only where it was written for the customer: a rejected
 * request, or one that failed inspection. On anything else it's an internal
 * remark ("refunded from the Razorpay dashboard…") and must not leave the admin.
 */
export function noteForCustomer(r: {
  status: string;
  qcOutcome: "pass" | "fail" | null;
  adminNote: string | null;
  createdAt: Date;
}): string | null {
  if (r.status !== "rejected" && r.qcOutcome !== "fail") return null;
  return r.createdAt >= NOTES_SHOWN_FROM ? r.adminNote : null;
}

/**
 * The "Sent via: …" line of the `exchange_shipped` message — how the
 * replacement is travelling, in words a customer can use.
 *
 *  - A Delhivery shipment gives the waybill so they can track it.
 *  - A shipment sent some other way (Porter, hand-delivered…) gives the carrier
 *    the admin typed, plus their tracking reference if they entered one.
 */
export function shippedViaText(
  how: { kind: "delhivery"; awb: string } | { kind: "manual"; carrier: string; reference?: string | null },
): string {
  if (how.kind === "delhivery") {
    return cleanTemplateVariable(`Delhivery · tracking number ${how.awb}`);
  }
  const reference = how.reference?.trim();
  return cleanTemplateVariable(reference ? `${how.carrier} · ${reference}` : how.carrier);
}

/**
 * The "your replacement is on its way" WhatsApp, sent the moment an admin
 * books or records an exchange's replacement shipment. It is the follow-up to
 * `exchange_received` ("once it's cleared, we'll ship your replacement") — and
 * for a replacement sent by Porter or in person, the only notice the customer
 * gets, since Delhivery's own updates only cover parcels it carries.
 *
 * `via` is the already-built "Sent via" text (see `shippedViaText`).
 */
export function exchangeShippedMessage(v: {
  firstName: string;
  orderNumber: string;
  via: string;
}): { templateKey: Extract<WhatsappTemplateKey, "exchange_shipped">; bodyValues: string[] } {
  return {
    templateKey: "exchange_shipped",
    bodyValues: [v.firstName, v.orderNumber, v.via],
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
 *  - A return paid online says the refund went to the original payment method.
 *  - A Cash on Delivery return can't say that: nothing has been sent yet. The
 *    admin still has to pay it by UPI, and `refund_processed` follows once they
 *    confirm they have.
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
  paymentMethod: "prepaid" | "cod",
): string {
  const refunding = refundPaise > 0;
  if (type === "exchange") {
    return refunding
      ? `We're unable to go ahead with the exchange for this item, so a refund of ₹${rupeesText} is on its way to you.`
      : "We're unable to go ahead with the exchange for this item.";
  }
  if (!refunding) return "No refund could be issued for this item.";
  return paymentMethod === "cod"
    ? `A refund of ₹${rupeesText} will be sent to you by UPI.`
    : `A refund of ₹${rupeesText} has been processed to your original payment method.`;
}
