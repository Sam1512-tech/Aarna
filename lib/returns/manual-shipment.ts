/**
 * A replacement sent some way other than Delhivery — handed to Porter, or
 * delivered in person — is recorded in the same `returns.outbound_awb` column a
 * real Delhivery waybill uses, tagged with this prefix (`MANUAL:Porter · ORD-9921`).
 * No schema change; the tag is what lets everything tell the two apart.
 *
 * Why it matters beyond display: a tagged value is not a waybill, so Delhivery
 * has nothing to say about it. The tracking sweep must skip it (otherwise it
 * asks Delhivery about a reference it has no record of every 5 minutes and
 * learns nothing), and nothing will ever move such a request to "delivered" on
 * its own — an admin does that by hand (`markExchangeDeliveredManually`).
 *
 * Plain module (no "use server") so the actions, the queries and the tests can
 * all import the one definition. The order flow uses the same convention for
 * `orders.awb_number` (`markOrderShippedManually`).
 */

import { OUTBOUND_AWB_MAX } from "./limits";

export const MANUAL_SHIPMENT_PREFIX = "MANUAL:";

/** Room left for "carrier · reference" once the prefix is in the column. */
export const MANUAL_SHIPMENT_TEXT_MAX = OUTBOUND_AWB_MAX - MANUAL_SHIPMENT_PREFIX.length;

/** The SQL LIKE pattern matching every manually-recorded shipment reference. */
export const MANUAL_SHIPMENT_LIKE = `${MANUAL_SHIPMENT_PREFIX}%`;

/** True for a reference recorded by hand rather than a real Delhivery waybill. */
export function isManualShipmentRef(ref: string | null | undefined): boolean {
  return typeof ref === "string" && ref.startsWith(MANUAL_SHIPMENT_PREFIX);
}

/** "Porter · ORD-9921", or just "Porter" when there's no tracking reference. */
export function manualShipmentText(carrier: string, reference?: string | null): string {
  return [carrier.trim(), reference?.trim()].filter(Boolean).join(" · ");
}
