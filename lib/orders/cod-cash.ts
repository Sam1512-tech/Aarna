import type { FulfillmentStatus } from "./fulfillment-transitions";
import { isCalledOff } from "./called-off";
import { isDelhiveryWaybill } from "./shipping-rules";

/**
 * When a Cash on Delivery order may be marked as paid, and when that may be
 * taken back. One copy, used by the admin actions and by the order page.
 *
 * Customers sometimes pay before the parcel arrives (by UPI, say). The order is
 * then "paid" but not delivered, and it only counts (its coupon, the customer's
 * 4th order) once it is both.
 */

interface CodOrder {
  paymentMethod: string;
  paymentStatus: string;
  fulfillmentStatus: FulfillmentStatus;
  awbNumber: string | null;
}

/** While Delhivery is being booked, whether it collects the cash is already decided. */
const BOOKING =
  "A shipment is being created for this order, so this can't change right now. If it stays like this, see Shipment above.";

/** True once a Cash on Delivery order is paid for and has arrived. */
export function codCounts(order: Omit<CodOrder, "awbNumber">): boolean {
  return (
    order.paymentMethod === "cod" &&
    order.paymentStatus === "paid" &&
    order.fulfillmentStatus === "delivered"
  );
}

/** Why the cash can't be marked as collected, or null if it can. */
export function whyCashCantBeMarked(order: CodOrder): string | null {
  if (order.paymentMethod !== "cod") return "This isn't a Cash on Delivery order";
  if (order.paymentStatus !== "cod_pending") {
    return "This order's cash collection is already confirmed";
  }
  if (isCalledOff(order.fulfillmentStatus)) {
    return `Order is ${order.fulfillmentStatus}, so there is no cash to collect`;
  }
  if (order.awbNumber === "PENDING" && order.fulfillmentStatus !== "delivered") return BOOKING;
  return null;
}

/**
 * Why "paid" can't be taken back, or null if it can: for a wrong click, or once
 * the money went back to the customer. Not after delivery, when the order has
 * been counted, and not while Delhivery is carrying it: its delivered update
 * would mark the cash as collected again.
 */
export function whyCashCantBeUndone(order: CodOrder): string | null {
  if (order.paymentMethod !== "cod") return "This isn't a Cash on Delivery order";
  if (order.paymentStatus !== "paid") return "This order isn't marked as paid";
  if (order.fulfillmentStatus === "delivered") {
    return "Order is delivered, so it stays paid. To send money back, use a return.";
  }
  if (isCalledOff(order.fulfillmentStatus)) return null;
  if (order.awbNumber === "PENDING") return BOOKING;
  if (isDelhiveryWaybill(order.awbNumber)) {
    return "Delhivery is already carrying this order, so it stays paid.";
  }
  return null;
}
