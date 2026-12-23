import { and, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { applyStockMovement } from "@/lib/db/queries/inventory";

const { inventoryMovements } = schema;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The stock for an exchange's replacement is taken once: when inspection
 * passes, or when it ships if it passed before that rule existed. The stock
 * history row is the record of it, under a reference only that exchange uses
 * (the plain order number would match the original sale too).
 */
export function exchangeStockRef(orderNumber: string, returnId: string): string {
  return `${orderNumber} exchange ${returnId.slice(0, 8)}`;
}

/**
 * Takes the replacement's stock unless this exchange already has it. Run it in
 * the same transaction as the change to the return, with that row locked.
 *
 * False means there isn't enough: the caller must throw, so the part that was
 * taken is put back with everything else.
 */
export async function takeExchangeStock(
  tx: Tx,
  exchange: { returnId: string; orderNumber: string; variantId: string; quantity: number },
): Promise<boolean> {
  const referenceId = exchangeStockRef(exchange.orderNumber, exchange.returnId);
  const [taken] = await tx
    .select({ id: inventoryMovements.id })
    .from(inventoryMovements)
    .where(
      and(
        eq(inventoryMovements.variantId, exchange.variantId),
        eq(inventoryMovements.referenceId, referenceId),
      ),
    )
    .limit(1);
  if (taken) return true;

  const { missing } = await applyStockMovement(
    [{ variantId: exchange.variantId, quantity: exchange.quantity }],
    -1,
    "sale",
    referenceId,
    tx,
  );
  return missing === 0;
}

/** Which of these exchanges already have their replacement put aside. */
export async function findReservedExchanges(
  exchanges: { id: string; orderNumber: string }[],
): Promise<Set<string>> {
  if (exchanges.length === 0) return new Set();
  const refs = exchanges.map((e) => exchangeStockRef(e.orderNumber, e.id));
  const rows = await db
    .select({ referenceId: inventoryMovements.referenceId })
    .from(inventoryMovements)
    .where(inArray(inventoryMovements.referenceId, refs));
  const found = new Set(rows.map((r) => r.referenceId));
  return new Set(exchanges.filter((_, i) => found.has(refs[i])).map((e) => e.id));
}
