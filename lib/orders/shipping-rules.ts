import {
  isManualShipmentRef,
  MANUAL_SHIPMENT_PREFIX,
  MANUAL_SHIPMENT_TEXT_MAX,
  manualShipmentText,
} from "@/lib/returns/manual-shipment";
import type { FulfillmentStatus } from "./fulfillment-transitions";

/**
 * When an order may be shipped, and what may be written into
 * `orders.awb_number`. One copy, used by the admin actions that enforce it and
 * by the order page that shows it, so the page never offers something the
 * action would refuse.
 */

/** `orders.awb_number` is a varchar(60). */
export const AWB_MAX_LENGTH = 60;

/** The statuses an order can be shipped from. */
export const SHIPPABLE_STATUSES: readonly FulfillmentStatus[] = ["pending", "processing"];

interface OrderState {
  paymentMethod: string;
  paymentStatus: string;
  fulfillmentStatus: FulfillmentStatus;
}

/** Cash on Delivery ships before it is paid, so "cod_pending" is ready to go. */
function isPaidFor(order: OrderState): boolean {
  return (
    order.paymentStatus === "paid" ||
    (order.paymentMethod === "cod" && order.paymentStatus === "cod_pending")
  );
}

function whyNot(
  order: OrderState,
  paidFor: boolean,
  statuses: readonly FulfillmentStatus[],
): string | null {
  if (!paidFor) return "Order is not paid yet";
  if (!statuses.includes(order.fulfillmentStatus)) {
    return `Order is ${order.fulfillmentStatus.replaceAll("_", " ")}`;
  }
  return null;
}

/** Why this order can't be shipped, or null if it can. */
export function whyNotShippable(order: OrderState): string | null {
  return whyNot(order, isPaidFor(order), SHIPPABLE_STATUSES);
}

/**
 * Why an AWB can't be put on this order, or null if it can. A little wider than
 * shipping it from here, because the number may belong to a parcel that already
 * exists: one on its way (a wrong AWB being corrected, or an order set to
 * "shipped" by hand), or the rest of an order that was partly refunded.
 */
export function whyNotAttachable(order: OrderState): string | null {
  return whyNot(order, isPaidFor(order) || order.paymentStatus === "partially_refunded", [
    ...SHIPPABLE_STATUSES,
    "shipped",
    "out_for_delivery",
  ]);
}

/** The shipment an order already has, in words. */
export function shipmentLabel(awbNumber: string): string {
  return isManualShipmentRef(awbNumber)
    ? `Already recorded as shipped via ${awbNumber.slice(MANUAL_SHIPMENT_PREFIX.length)}`
    : `Already has AWB ${awbNumber}`;
}

/**
 * Why a new shipment can't be added to this order, or null if it can. "PENDING"
 * is the claim createDelhiveryShipment holds while it books; it stays behind
 * when a parcel was, or may have been, booked without its AWB being saved here,
 * so it never means "try again" (clearShipmentClaim is the way back).
 */
export function whyNoNewShipment(order: OrderState & { awbNumber: string | null }): string | null {
  if (order.awbNumber === "PENDING") {
    return whyNotAttachable(order) === null
      ? "A shipment was already started for this order. If its AWB isn't here after a minute, look for the order in Delhivery's panel and attach its AWB below. Don't create it again unless it isn't there."
      : "A shipment was started for this order before it changed. Check Delhivery's panel, and cancel it there if it was booked.";
  }
  return order.awbNumber ? shipmentLabel(order.awbNumber) : whyNotShippable(order);
}

/**
 * How old a "PENDING" claim must be before it can be cleared by hand. Longer
 * than booking ever takes, so one that is still working is never cut off.
 */
export const SHIPMENT_CLAIM_MINUTES = 2;

/** Why this carrier + reference can't be recorded, or null if it can. */
export function manualShipmentProblem(carrier: string, trackingReference = ""): string | null {
  if (!carrier.trim()) return "Carrier / method is required (e.g. Porter, hand-delivered)";
  const { length } = manualShipmentText(carrier, trackingReference);
  if (length > MANUAL_SHIPMENT_TEXT_MAX) {
    return `The carrier and tracking reference can be ${MANUAL_SHIPMENT_TEXT_MAX} characters together, and this is ${length}. If it's a tracking link, use only the order number in it.`;
  }
  return null;
}

/**
 * True for a courier's name typed where the AWB goes ("porter"). That is how
 * Porter deliveries were often recorded, and a name isn't a number: it repeats
 * from order to order, and Delhivery can't track it. Every waybill has digits.
 */
export function isCourierName(awb: string): boolean {
  return !/\d/.test(awb);
}

/**
 * True when Delhivery is carrying the order under this number, so its updates
 * reach the site by themselves. Its numbers are digits only. Anything else is an
 * order sent another way (another courier's number typed as the AWB included),
 * one without a number, or a booking that never got its AWB ("PENDING").
 */
export function isDelhiveryWaybill(awb: string | null): boolean {
  return awb !== null && /^\d+$/.test(awb);
}

/** The value saved for a shipment sent outside Delhivery: `MANUAL:Porter · ORD-9921`. */
export function manualShipmentReference(carrier: string, trackingReference = ""): string {
  return MANUAL_SHIPMENT_PREFIX + manualShipmentText(carrier, trackingReference);
}
