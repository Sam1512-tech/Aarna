import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { findReturnPickups } from "@/lib/delhivery";

const { returns, orderItems, orders } = schema;

/** While the piece is still with the customer or on its way back. */
const ON_ITS_WAY_BACK = ["approved", "picked"] as const;

export interface ReturnPickupSyncResult {
  checked: number;
  updated: number;
  errors: number;
}

/**
 * Notes the courier pickup on every approved return and exchange, so the admin
 * and the customer can see and track it. The pickup is booked by hand in
 * Delhivery's panel, which doesn't tell the site, so the 5-minute cron looks.
 *
 * Only a pickup that's still under way is noted. A finished one belongs to
 * another piece of the order that's already back, and would promise a courier
 * nobody booked. One that Delhivery has cancelled is replaced by the next one
 * booked, or taken off if there's none. A number that Delhivery doesn't list
 * stays: finding nothing isn't proof that it's gone.
 */
export async function syncReturnPickups(): Promise<ReturnPickupSyncResult> {
  const open = await db
    .select({
      id: returns.id,
      orderNumber: orders.orderNumber,
      reversePickupAwb: returns.delhiveryReversePickupId,
    })
    .from(returns)
    .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(inArray(returns.status, [...ON_ITS_WAY_BACK]))
    .orderBy(asc(returns.createdAt));

  let updated = 0;
  let errors = 0;

  for (const { id, orderNumber, reversePickupAwb: current } of open) {
    try {
      const pickups = await findReturnPickups(orderNumber);
      if (current && !pickups.some((p) => p.awb === current && p.state === "cancelled")) continue;

      const next = await firstUnused(pickups.filter((p) => p.state === "open").map((p) => p.awb));
      if (next === current) continue;

      // Only if nothing changed while Delhivery was answering.
      const saved = await db
        .update(returns)
        .set({ delhiveryReversePickupId: next })
        .where(
          and(
            eq(returns.id, id),
            inArray(returns.status, [...ON_ITS_WAY_BACK]),
            current
              ? eq(returns.delhiveryReversePickupId, current)
              : isNull(returns.delhiveryReversePickupId),
          ),
        )
        .returning({ id: returns.id });
      updated += saved.length;
    } catch (err) {
      errors++;
      console.error(`[sync-delivery-status] pickup check failed for ${orderNumber}:`, err);
    }
  }

  return { checked: open.length, updated, errors };
}

/** Two pieces of one order can go back separately, each with its own pickup under
 *  the same order number, and Delhivery doesn't say which is for which. So the
 *  oldest request gets the first. One pickup is never noted on both: if the
 *  second was never booked, nobody would notice. The returns page points from the
 *  one without to the one with. */
async function firstUnused(awbs: string[]): Promise<string | null> {
  if (awbs.length === 0) return null;
  const used = await db
    .select({ reversePickupAwb: returns.delhiveryReversePickupId })
    .from(returns)
    .where(inArray(returns.delhiveryReversePickupId, awbs));
  return awbs.find((awb) => !used.some((r) => r.reversePickupAwb === awb)) ?? null;
}
