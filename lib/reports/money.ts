/** Shared by the report exports (CSV, Excel, PDF). */

export type ReportRow = (string | number)[];

/** Amount columns are the ones whose header says so, e.g. "Total (Rs.)". */
export function isMoneyColumn(header: string): boolean {
  return header.endsWith("(Rs.)");
}

/**
 * The payment statuses that mean money came in. The dashboard's revenue
 * (getOrderStats) counts the same three.
 */
const COLLECTED = ["paid", "refunded", "partially_refunded"];

export function isCollected(paymentStatus: string): boolean {
  return COLLECTED.includes(paymentStatus);
}

/** Adds rupee amounts without the stray 0.0000001 that decimals leave behind. */
export function sumRupees(amounts: number[]): number {
  return Math.round(amounts.reduce((sum, n) => sum + n, 0) * 100) / 100;
}

/** Writes the amount columns as text, for the file types that have no numbers. */
export function moneyAsText(
  headers: string[],
  rows: ReportRow[],
  format: (rupees: number) => string,
): ReportRow[] {
  return rows.map((row) =>
    row.map((cell, i) =>
      typeof cell === "number" && isMoneyColumn(headers[i]) ? format(cell) : cell,
    ),
  );
}
