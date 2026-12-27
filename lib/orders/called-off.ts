import { formatINR } from "@/lib/utils";
import type { FulfillmentStatus } from "./fulfillment-transitions";

/** True for an order that won't reach the customer: cancelled, or returned to sender. */
export function isCalledOff(status: FulfillmentStatus): boolean {
  return status === "cancelled" || status === "returned";
}

interface OrderMoney {
  paymentMethod: string;
  paymentStatus: string;
  total: number;
}

/**
 * What has to happen to the customer's money when an order is called off, in one
 * sentence for the admin. Nothing is refunded automatically: `due` means the
 * money still has to go back. Refunding it in Razorpay changes the payment
 * status (refund webhook), which is what clears it. A COD order paid before
 * delivery is cleared by the admin, once the money was sent (undoCodCollected).
 */
export function refundNote(order: OrderMoney): { due: boolean; text: string } {
  switch (order.paymentStatus) {
    case "paid":
      return {
        due: true,
        text: `${formatINR(order.total)} was paid and still has to be refunded ${order.paymentMethod === "cod" ? "by UPI" : "in Razorpay"}.`,
      };
    case "refunded":
      return { due: false, text: "The payment has already been refunded." };
    case "partially_refunded":
      return { due: false, text: "Part of the payment has already been refunded. Check Razorpay for the rest." };
    case "cod_pending":
      return { due: false, text: "It's Cash on Delivery and isn't marked as paid. Unless the customer already paid another way, there is nothing to refund." };
    default:
      return { due: false, text: "It was never paid, so there is nothing to refund." };
  }
}
