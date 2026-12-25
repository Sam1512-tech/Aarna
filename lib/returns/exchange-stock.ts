import { eq, inArray } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { applyStockMovement, getStockTakenByOrder } from "@/lib/db/queries/inventory";

const { inventoryMovements } = schema;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The stock for an exchange's replacement is taken once: when inspection
 * passes, or when it ships if it passed before that rule existed. The stock
 * history is the record of it, under a reference only that exchange uses (the
 * plain order number would match the original sale too). It can be given back
 * (releaseExchangeStock) and taken again, so what counts is the sum of its rows.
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
  const held = await getStockTakenByOrder(referenceId, tx);
  if (held.some((line) => line.variantId === exchange.variantId)) return true;

  const { missing } = await applyStockMovement(
    [{ variantId: exchange.variantId, quantity: exchange.quantity }],
    -1,
    "sale",
    referenceId,
    tx,
  );
  return missing === 0;
}

/** Puts the replacement back on sale. False (and nothing changed) if this
 *  exchange doesn't have it. Same rules for the transaction as takeExchangeStock. */
export async function releaseExchangeStock(
  tx: Tx,
  exchange: { returnId: string; orderNumber: string },
): Promise<boolean> {
  const referenceId = exchangeStockRef(exchange.orderNumber, exchange.returnId);
  const held = await getStockTakenByOrder(referenceId, tx);
  await applyStockMovement(held, 1, "return", referenceId, tx);
  return held.length > 0;
}

/**
 * True once this exchange has passed an inspection, also when that was undone
 * since: the piece the customer sent back is on sale from then on, and a second
 * pass must not add it again.
 */
export async function hasPassedBefore(
  tx: Tx,
  exchange: { returnId: string; orderNumber: string },
): Promise<boolean> {
  const [row] = await tx
    .select({ id: inventoryMovements.id })
    .from(inventoryMovements)
    .where(eq(inventoryMovements.referenceId, exchangeStockRef(exchange.orderNumber, exchange.returnId)))
    .limit(1);
  return Boolean(row);
}

/** Per exchange id: "held" while its replacement is put aside, "released" once
 *  it was given back. Not in the result: never put aside. */
export async function findExchangeStock(
  exchanges: { id: string; orderNumber: string }[],
): Promise<Map<string, "held" | "released">> {
  if (exchanges.length === 0) return new Map();
  const refs = exchanges.map((e) => exchangeStockRef(e.orderNumber, e.id));
  const rows = await db
    .select({ referenceId: inventoryMovements.referenceId, delta: inventoryMovements.delta })
    .from(inventoryMovements)
    .where(inArray(inventoryMovements.referenceId, refs));
  const net = new Map<string | null, number>();
  for (const r of rows) net.set(r.referenceId, (net.get(r.referenceId) ?? 0) + r.delta);
  return new Map(
    exchanges.flatMap((e, i) => {
      const sum = net.get(refs[i]);
      return sum === undefined ? [] : [[e.id, sum < 0 ? "held" : "released"] as const];
    }),
  );
}
