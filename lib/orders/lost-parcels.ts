import { and, eq, gt, isNotNull, or, sql } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { findLostParcels, TRACK_AT_ONCE } from "@/lib/delhivery";
import { emailAdmins } from "@/lib/security/alert-admin";

const { messageLog, orderItems, orders, returns } = schema;

/** message_log.template_key of the email about a lost parcel. */
const LOST_PARCEL_ALERT = "lost_parcel";

/** The one Delhivery lost before this check existed was settled by hand. In
 *  Delhivery's own time, which is Indian time without saying so. */
const REPORT_FROM = "2026-12-25";

/** Delhivery forgets a parcel after about two and a half months. */
const LOOK_BACK = sql`now() - interval '60 days'`;

type Kind = "order" | "undelivered" | "replacement" | "returned";

interface Parcel {
  awb: string;
  kind: Kind;
  orderId: string;
  orderNumber: string;
  /** What the site says about it now. */
  status: string;
}

const ASK_FIRST = "It may still have arrived, so ask the customer first.";
const CLAIM = "Claim the loss from Delhivery.";
// Neither a second parcel nor a hand-made refund changes the stock by itself.
const SEND_ANOTHER = "send another one and take that piece out of stock in Inventory";

const TEXT: Record<Kind, { what: (orderNumber: string) => string; todo: string[] }> = {
  order: {
    what: (n) => `the parcel for order ${n}`,
    todo: [ASK_FIRST, `If it didn't, ${SEND_ANOTHER}, or give the money back if they've paid.`, CLAIM],
  },
  undelivered: {
    what: (n) => `the undelivered parcel for order ${n}, on its way back to you`,
    todo: ["Check if it has come back. If it hasn't, don't add it to stock.", CLAIM],
  },
  replacement: {
    what: (n) => `the replacement for order ${n}`,
    todo: [
      ASK_FIRST,
      `If it didn't, ${SEND_ANOTHER}, or give the money back. The Returns page has no button for either: use Delhivery's panel, or Razorpay or UPI.`,
      CLAIM,
    ],
  },
  returned: {
    what: (n) => `the piece a customer is sending back from order ${n}`,
    todo: [
      "Check if it has come in. If it hasn't, don't set the request to received or press Pass. That tells the customer it arrived, and puts a piece you don't have on sale.",
      "Agree on the refund or the replacement with the customer yourself.",
      CLAIM,
    ],
  },
};

/**
 * Emails the admins, once per parcel, when Delhivery says it has lost one. It
 * changes nothing on the site: what happens next is for a person to decide, and
 * a "lost" parcel has turned up at the customer's before.
 *
 * It asks about every recent parcel, not only those on their way, because
 * Delhivery has called one lost four days after calling it delivered.
 */
export async function reportLostParcels(): Promise<{
  checked: number;
  reported: number;
  errors: number;
}> {
  const parcels = await findRecentParcels();
  let reported = 0;
  let errors = 0;

  for (let i = 0; i < parcels.length; i += TRACK_AT_ONCE) {
    const batch = parcels.slice(i, i + TRACK_AT_ONCE);
    try {
      const lost = await findLostParcels(batch.map((p) => p.awb));
      for (const { awb, since } of lost) {
        const parcel = batch.find((p) => p.awb === awb);
        if (!parcel || (since && since < REPORT_FROM)) continue;
        if (await tellAdmins(parcel)) reported++;
      }
    } catch (err) {
      errors++;
      console.error("[lost-parcels] check failed:", err);
    }
  }

  return { checked: parcels.length, reported, errors };
}

async function findRecentParcels(): Promise<Parcel[]> {
  const [sent, requests] = await Promise.all([
    db
      .select({
        awb: orders.awbNumber,
        orderId: orders.id,
        orderNumber: orders.orderNumber,
        status: orders.fulfillmentStatus,
      })
      .from(orders)
      .where(and(isNotNull(orders.awbNumber), gt(orders.createdAt, LOOK_BACK))),
    db
      .select({
        outboundAwb: returns.outboundAwb,
        pickupAwb: returns.delhiveryReversePickupId,
        orderId: orders.id,
        orderNumber: orders.orderNumber,
        status: returns.status,
      })
      .from(returns)
      .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(
        and(
          or(isNotNull(returns.outboundAwb), isNotNull(returns.delhiveryReversePickupId)),
          gt(returns.createdAt, LOOK_BACK),
        ),
      ),
  ]);

  const parcels: (Omit<Parcel, "awb"> & { awb: string | null })[] = [
    ...sent.map((o) => ({
      ...o,
      kind: o.status === "returned" ? ("undelivered" as const) : ("order" as const),
    })),
    ...requests.flatMap(({ outboundAwb, pickupAwb, ...request }) => [
      { ...request, awb: outboundAwb, kind: "replacement" as const },
      // Once the piece is here, what Delhivery says about it doesn't matter.
      ...(request.status === "approved" || request.status === "picked"
        ? [{ ...request, awb: pickupAwb, kind: "returned" as const }]
        : []),
    ]),
  ];
  // A waybill is all digits. The same columns also hold "MANUAL:…", "PENDING"
  // and a courier's name, for parcels Delhivery doesn't have.
  return parcels.filter((p): p is Parcel => /^\d+$/.test(p.awb ?? ""));
}

/** True if the email went out now. Not again once it has, and a failed one waits
 *  an hour, because this runs every 5 minutes. */
async function tellAdmins(parcel: Parcel): Promise<boolean> {
  const [told] = await db
    .select({ id: messageLog.id })
    .from(messageLog)
    .where(
      and(
        eq(messageLog.templateKey, LOST_PARCEL_ALERT),
        sql`${messageLog.payload}->>'awb' = ${parcel.awb}`,
        or(eq(messageLog.status, "sent"), gt(messageLog.createdAt, sql`now() - interval '1 hour'`)),
      ),
    )
    .limit(1);
  if (told) return false;

  // Written down first: an email that can't be recorded would go out every time.
  const [log] = await db
    .insert(messageLog)
    .values({
      channel: "email",
      toAddress: "admins",
      templateKey: LOST_PARCEL_ALERT,
      payload: { awb: parcel.awb },
      orderId: parcel.orderId,
    })
    .returning({ id: messageLog.id });

  const { what, todo } = TEXT[parcel.kind];
  const base = (process.env.NEXT_PUBLIC_APP_URL ?? "https://shopaarna.in").replace(/\/+$/, "");
  const onOrder = parcel.kind === "order" || parcel.kind === "undelivered";
  const sent = await emailAdmins({
    subject: `[Aarna] Delhivery lost a parcel — ${parcel.orderNumber}`,
    headline: `Delhivery says it has lost ${what(parcel.orderNumber)}`,
    lines: [
      `Tracking number: ${parcel.awb}. The site shows it as "${parcel.status.replace(/_/g, " ")}", and that hasn't been changed.`,
      ...todo,
    ],
    link: onOrder
      ? { href: `${base}/studio/orders/${parcel.orderNumber}`, label: "Open the order" }
      : { href: `${base}/studio/returns`, label: "Open Returns" },
  });

  await db
    .update(messageLog)
    .set({ status: sent ? "sent" : "failed", updatedAt: new Date() })
    .where(eq(messageLog.id, log.id));
  return sent;
}
