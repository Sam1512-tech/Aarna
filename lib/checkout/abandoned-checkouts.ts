import { getUnpaidOnlineOrders, releaseOrderHold } from "@/lib/db/queries/orders";
import { hasLivePayment } from "@/lib/razorpay";

/** How long to wait for Razorpay before leaving a hold as it is. */
const RAZORPAY_WAIT_MS = 4000;
/** An order this new with no Razorpay id is still being set up by another request. */
const SETUP_GRACE_MS = 60 * 1000;

/**
 * Gives back the stock held by a customer's own checkouts that they walked away
 * from (closed the payment window, closed the tab, pressed Back).
 *
 * Starting a checkout sets the pieces aside for CHECKOUT_HOLD_MINUTES. That's
 * right while someone is paying, but it also kept the last piece "sold out" for
 * everyone — the person who had just closed the window included.
 *
 * Razorpay is asked first, and anything but a clear "no payment under way" keeps
 * the hold: a UPI request can be approved after the window is closed. If a
 * payment does start in the moment between asking and releasing, markOrderPaid
 * still accepts it and takes the stock again.
 *
 * `paymentUnderWay` is true when one of them may still be paid: ordering again
 * could mean paying twice. That includes an order whose hold already ended by
 * itself. `stillHolding` is true when that payment is also keeping its pieces.
 *
 * Never throws: not being able to release early only means the normal expiry
 * does it later, which must not stop someone from checking out.
 */
export async function releaseAbandonedCheckouts(
  customerId: string,
  onlyOrderNumber?: string,
): Promise<{ released: number; paymentUnderWay: boolean; stillHolding: boolean }> {
  let released = 0;
  let paymentUnderWay = false;
  let stillHolding = false;
  try {
    const unpaid = (await getUnpaidOnlineOrders(customerId)).filter(
      (order) => onlyOrderNumber === undefined || order.orderNumber === onlyOrderNumber,
    );
    await Promise.all(
      unpaid.map(async (order) => {
        if (!order.razorpayOrderId) {
          // No payment window was ever opened for it. If it's new, another
          // request may be about to open one.
          if (Date.now() - order.createdAt.getTime() <= SETUP_GRACE_MS) return;
        } else if (await mayStillBePaid(order.razorpayOrderId)) {
          paymentUnderWay = true;
          if (order.paymentStatus === "pending") stillHolding = true;
          return;
        }
        if (order.paymentStatus !== "pending") return; // nothing held any more
        if (await releaseOrderHold(order.id)) released += 1;
      }),
    );
  } catch (err) {
    console.error("[checkout] couldn't release abandoned checkouts:", err);
  }
  return { released, paymentUnderWay, stillHolding };
}

/**
 * Whether Razorpay has (or may yet get) money for this order. Only a clear "no"
 * is false: when Razorpay can't be reached in time the answer is "maybe", so
 * nobody is told a payment failed, or loses their pieces, over a slow reply.
 */
export async function mayStillBePaid(razorpayOrderId: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      hasLivePayment(razorpayOrderId),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), RAZORPAY_WAIT_MS);
      }),
    ]);
  } catch (err) {
    console.error(`[checkout] couldn't check payments for ${razorpayOrderId}:`, err);
    return true;
  } finally {
    clearTimeout(timer);
  }
}
