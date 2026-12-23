/**
 * "Send order updates over WhatsApp" — one setting per customer
 * (customers.whatsapp_opt_in), on by default, shown in two places: the profile
 * and checkout.
 *
 * It used to be two unconnected settings: the profile switch was saved and never
 * read, while messages followed a tick box copied onto each order. Now the
 * customer's CURRENT setting decides every message, so switching it off also
 * stops messages about orders already on their way, and the choice made at
 * checkout is saved back to the customer. orders.whatsapp_opt_in stays as the
 * record of what was ticked for that order, and as the fallback below.
 */
import { and, eq, ne } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { safeDbRead } from "@/lib/db/safe-query";

const { customers, orders } = schema;

const LOOKUP_TIMEOUT_MS = 3000;

/**
 * Does the customer behind this order want WhatsApp messages right now?
 *
 * If that can't be read, `tickedAtCheckout` (the order's own copy) decides — a
 * database hiccup shouldn't cost a customer their order confirmation, nor
 * message someone who said no when ordering.
 */
export async function wantsWhatsApp(orderId: string, tickedAtCheckout: boolean): Promise<boolean> {
  const rows = await safeDbRead(
    db
      .select({ optIn: customers.whatsappOptIn })
      .from(orders)
      .innerJoin(customers, eq(customers.id, orders.customerId))
      .where(eq(orders.id, orderId))
      .limit(1)
      .execute(),
    { timeoutMs: LOOKUP_TIMEOUT_MS, fallback: [], label: "whatsapp preference" },
  );
  return rows[0]?.optIn ?? tickedAtCheckout;
}

/**
 * Saves the choice made at checkout as the customer's setting. Call it with the
 * order's own transaction, so an order can't exist with a choice that was lost.
 */
export async function saveWhatsAppChoice(
  tx: Pick<typeof db, "update">,
  customerId: string,
  optIn: boolean,
): Promise<void> {
  await tx
    .update(customers)
    .set({ whatsappOptIn: optIn })
    .where(and(eq(customers.id, customerId), ne(customers.whatsappOptIn, optIn)));
}
