/**
 * "How many pieces has this customer ordered" — shown on every row of the
 * admin Orders list so Arpitha can see, while managing an order, how much the
 * person behind it has bought in total (asked for Dec 21, 2026).
 *
 * It is a count of PIECES (the sum of each order line's quantity), not of
 * orders, over the customer's COUNTED orders — the exact same rule as the
 * 4th-order feature (lib/loyalty/fourth-order.ts): prepaid once paid, COD only
 * once delivered, never cancelled / returned / fully refunded / failed /
 * unpaid. The SQL that applies it is `getCustomerPieceCounts` in
 * lib/db/queries/loyalty.ts, built on the same `rankedCountedOrders` so the
 * Orders list, the 4th-order tag and the Customers page can never disagree
 * about which orders count.
 *
 * A piece stays counted if it was only part of a partly-refunded order — it
 * was ordered. (A fully refunded, cancelled or returned order drops out.)
 */

/** "1 piece" / "7 pieces". */
export function formatPieces(count: number): string {
  return `${count} ${count === 1 ? "piece" : "pieces"}`;
}
