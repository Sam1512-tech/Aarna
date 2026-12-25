import { asc, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/lib/db";

const { productVariants, inventoryMovements } = schema;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type MovementReason = "purchase" | "sale" | "return" | "adjustment" | "manual";

export interface StockMovementLine {
  variantId: string;
  quantity: number; // always positive — direction is applied separately
}

/**
 * Applies a signed stock change to each line, row-locking every variant
 * (SELECT ... FOR UPDATE) so
 * concurrent movements on the same variant (two sales, a sale racing a
 * restock) can't silently lose an update the way a plain read-then-write
 * would under Postgres's default READ COMMITTED isolation.
 *
 * Decrements clamp at 0 rather than throwing — this runs from the Razorpay
 * webhook after payment has already captured, so a variant that's oversold
 * (or was deleted after the order was placed) must never block recording the
 * paid order. The *actual* applied delta (not the requested one) is what
 * gets logged to inventory_movements, so the audit trail stays accurate.
 *
 * `tx` is the transaction of the change it belongs to: an order's or a return's
 * status and its stock must move together or not at all.
 *
 * Variants are always locked in the same order, so two orders holding the same
 * pieces in opposite bag order wait for each other instead of deadlocking.
 *
 * Returns how many pieces a decrement could NOT take because the stock had run
 * out (0 normally) — i.e. how many were sold that aren't there.
 */
export async function applyStockMovement(
  lines: StockMovementLine[],
  direction: 1 | -1,
  reason: MovementReason,
  referenceId: string,
  tx: Tx,
): Promise<{ missing: number }> {
  let missing = 0;
  for (const line of inLockOrder(lines)) {
    const [variant] = await tx
      .select({ stock: productVariants.stock })
      .from(productVariants)
      .where(eq(productVariants.id, line.variantId))
      .for("update");
    if (!variant) continue;

    const newStock = Math.max(0, variant.stock + direction * line.quantity);
    const actualDelta = newStock - variant.stock;
    missing += Math.abs(direction * line.quantity - actualDelta);
    if (actualDelta === 0) continue;

    await tx
      .update(productVariants)
      .set({ stock: newStock })
      .where(eq(productVariants.id, line.variantId));

    await tx.insert(inventoryMovements).values({
      variantId: line.variantId,
      delta: actualDelta,
      reason,
      referenceId,
    });
  }
  return { missing };
}

/**
 * Locks these variants in the usual order. For a change that takes one variant
 * and gives back another in separate steps, which would otherwise lock them in
 * the order of the steps.
 */
export async function lockVariants(variantIds: string[], tx: Tx): Promise<void> {
  await tx
    .select({ id: productVariants.id })
    .from(productVariants)
    .where(inArray(productVariants.id, variantIds))
    .orderBy(asc(productVariants.id))
    .for("update");
}

/**
 * What an order took out of stock and hasn't given back, per variant. Usually
 * the pieces ordered, but fewer when a late payment found some of them sold
 * (markOrderPaid): cancelling must not put a piece on sale that never came off
 * the shelf. Read it with the order's row locked.
 */
export async function getStockTakenByOrder(orderNumber: string, tx: Tx): Promise<StockMovementLine[]> {
  const movements = await tx
    .select({ variantId: inventoryMovements.variantId, delta: inventoryMovements.delta })
    .from(inventoryMovements)
    .where(eq(inventoryMovements.referenceId, orderNumber));
  const taken = new Map<string, number>();
  for (const m of movements) taken.set(m.variantId, (taken.get(m.variantId) ?? 0) - m.delta);
  return [...taken].flatMap(([variantId, quantity]) => (quantity > 0 ? [{ variantId, quantity }] : []));
}

/** The one order in which every stock change locks its variants. */
export function inLockOrder<T extends { variantId: string }>(lines: T[]): T[] {
  return [...lines].sort((a, b) => (a.variantId < b.variantId ? -1 : a.variantId > b.variantId ? 1 : 0));
}
