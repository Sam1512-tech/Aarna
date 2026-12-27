import { claimFourthOrderAlert, finishFourthOrderAlert } from "@/lib/db/queries/loyalty";
import { safeDbRead } from "@/lib/db/safe-query";
import { emailAdmins } from "@/lib/security/alert-admin";
import { formatINR } from "@/lib/utils";

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The configured recipient, or null when unset / not an email address. */
function alertRecipient(): string | null {
  const v = process.env.FOURTH_ORDER_ALERT_EMAIL?.trim();
  return v && EMAIL_SHAPE.test(v) ? v : null;
}

/**
 * Tells the shop owner (not the customer, and not every admin) when a
 * customer reaches their 4th order — so Arpitha can decide on a thank-you
 * coupon. It issues
 * nothing, touches no order/payment data and sends the customer NOTHING:
 * a single internal email (client decisions Dec 20, 2026: "ask or just
 * intimate the client", never auto-issue; customers are told nothing).
 *
 * Call it from exactly the places an order BECOMES counted, after that change
 * is committed:
 *   - prepaid: the payment.captured webhook, after markOrderPaid won
 *   - COD:     once it's both paid and delivered: Delhivery's "delivered" push
 *              (applyDelhiveryStatus), the admin "cash collected" action
 *              (markCodCollected), or an admin setting it to delivered
 *              (updateOrderFulfillmentStatus)
 * It's safe to call twice, or for two orders at once: claimFourthOrderAlert
 * keeps the record that makes it one email per customer.
 *
 * NEVER throws — a failed lookup or email must not touch the payment or
 * delivery that triggered it.
 */
export async function notifyIfFourthOrder(orderId: string): Promise<void> {
  try {
    // Goes to ONE person — the shop owner — not every admin account (client
    // decision Dec 20, 2026). The address is a setting, not hard-coded, so it
    // can change without a code change. If it's missing or malformed we send
    // nothing rather than guess a recipient: the badge and the Customers page
    // still show every 4th order.
    const to = alertRecipient();
    if (!to) {
      console.warn(
        "[fourth-order] FOURTH_ORDER_ALERT_EMAIL is not set to a valid email — 4th-order alert not sent",
      );
      return;
    }

    // Bounded: this runs at the tail of the payment webhook, and the pooler
    // can hang a query with no reply (see lib/db/safe-query.ts). A hung lookup
    // must cost at most this timeout, never stall the response — the worst
    // outcome is a missed email (the Customers page still shows the order).
    const m = await safeDbRead(claimFourthOrderAlert(orderId, to), {
      timeoutMs: 8000,
      fallback: null,
      label: "fourth-order milestone lookup",
    });
    if (!m) return;

    const who = m.customerName ? `${m.customerName} (${m.email})` : m.email;
    const how =
      m.paymentMethod === "cod" ? "cash on delivery, now delivered" : "paid online";
    const base = (process.env.NEXT_PUBLIC_APP_URL ?? "https://shopaarna.in").replace(/\/+$/, "");

    const sent = await emailAdmins({
      subject: `[Aarna] 4th order — ${m.orderNumber}`,
      headline: `${m.customerName ?? m.email} has reached their 4th order`,
      lines: [
        `Customer: ${who}${m.phone ? ` · ${m.phone}` : ""}`,
        `Order: ${m.orderNumber} · ${formatINR(m.total)} · ${how}`,
        "Nothing has been issued — whether they get a coupon, and what kind, is your call.",
        "An order only counts while it isn't cancelled, refunded or returned, so check the Customers page before you send anything.",
      ],
      link: { href: `${base}/studio/customers?filter=reached`, label: "Open the Customers page" },
      to: [to],
    });
    // Bounded too: callers wait for this before they count the order's coupon.
    await safeDbRead(finishFourthOrderAlert(m.logId, sent), {
      timeoutMs: 8000,
      fallback: undefined,
      label: "fourth-order alert outcome",
    });
  } catch (err) {
    console.error("[fourth-order] notification failed (order unaffected):", orderId, err);
  }
}
