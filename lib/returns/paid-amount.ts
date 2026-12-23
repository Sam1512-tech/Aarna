import { inArray } from "drizzle-orm";
import { db, schema } from "@/lib/db";

const { orderItems } = schema;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, "select"> | Pick<Tx, "select">;

/**
 * What a customer actually paid for each item of an order: its price less its
 * share of the order's coupon discount. This is what a return gives back (less
 * the return-shipping fee), never the item's list price.
 *
 * The share comes from calculateOrderGst, the same split the tax invoice and
 * the credit note use, so all three agree.
 */

/** The columns of an order_items row this needs. */
export interface PricedItem {
  id: string;
  unitPriceSnapshot: number;
  quantity: number;
  lineTotal: number;
}

/**
 * calculateOrderGst gives the last item any leftover paise, so the split depends
 * on item order, and Postgres promises none. Sorting by id keeps the answer the
 * same every time. Everything that works out a share must use this order.
 */
export function inShareOrder<T extends { id: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Paise paid per item id, across any number of orders. */
export async function paidPerItem(
  orders: { discount: number; items: PricedItem[] }[],
): Promise<Map<string, number>> {
  const paid = new Map<string, number>();
  for (const order of orders) {
    if (order.discount <= 0) {
      for (const item of order.items) paid.set(item.id, item.lineTotal);
      continue;
    }
    // Loaded only when there is a discount to split: this module also brings in
    // the PDF renderer, which the account pages otherwise never need.
    const { calculateOrderGst } = await import("@/lib/invoice/generate");
    const items = inShareOrder(order.items);
    const { lines } = calculateOrderGst(
      items.map((i) => ({ ...i, unitPrice: i.unitPriceSnapshot })),
      order.discount,
      false,
    );
    items.forEach((item, i) => paid.set(item.id, lines[i].discountedLineTotal));
  }
  return paid;
}

/**
 * Same, reading the items itself. An order without a discount needs no lookup
 * (its items were paid in full), so only discounted orders appear in the result:
 * callers use `paid.get(itemId) ?? lineTotal`.
 */
export async function getPaidPerItem(
  orders: { id: string; discount: number }[],
  reader: Reader = db,
): Promise<Map<string, number>> {
  const discounted = new Map(orders.filter((o) => o.discount > 0).map((o) => [o.id, o.discount]));
  if (discounted.size === 0) return new Map();

  const rows = await reader
    .select({
      id: orderItems.id,
      orderId: orderItems.orderId,
      unitPriceSnapshot: orderItems.unitPriceSnapshot,
      quantity: orderItems.quantity,
      lineTotal: orderItems.lineTotal,
    })
    .from(orderItems)
    .where(inArray(orderItems.orderId, [...discounted.keys()]));

  return paidPerItem(
    [...discounted].map(([id, discount]) => ({
      discount,
      items: rows.filter((r) => r.orderId === id),
    })),
  );
}
