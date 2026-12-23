import { NextResponse } from "next/server";
import { verifyWebhookSignature } from "@/lib/razorpay";
import { generateInvoicePdf } from "@/lib/invoice/generate";
import {
  buildInvoiceData,
  checkCouponPerCustomerOverage,
  clearPurchasedCartItems,
  getOrderByRazorpayId,
  getReturnShippingFeeForRefund,
  incrementCouponUsage,
  markOrderPaid,
  recordRefund,
} from "@/lib/db/queries/orders";
import { sendEmail } from "@/lib/resend";
import { notifyWhatsApp, firstNameFromAddress, rupees } from "@/lib/whatsapp/notify";
import { alertAdminSuspiciousActivity } from "@/lib/security/alert-admin";
import { notifyIfFourthOrder } from "@/lib/loyalty/notify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const rawBody = await req.text();
  const signature = req.headers.get("x-razorpay-signature");

  if (!signature || !verifyWebhookSignature(rawBody, signature)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  const event = JSON.parse(rawBody);

  switch (event?.event) {
    case "payment.captured": {
      const payment = event.payload?.payment?.entity;
      if (!payment?.order_id) break;

      const order = await getOrderByRazorpayId(payment.order_id);
      if (!order) {
        console.error("[razorpay webhook] order not found for", payment.order_id);
        break;
      }

      // Cheap pre-check to skip the invoice-number sequence for the common
      // case, but NOT the real idempotency guard — Razorpay documents
      // at-least-once delivery, so two deliveries can both reach this line
      // reading "pending". The real guard is markOrderPaid's own conditional
      // UPDATE below; only its winner runs the paid-order side effects.
      if (order.paymentStatus === "paid") break;

      // Also takes the pieces out of stock again if their hold had ended.
      const paidResult = await markOrderPaid(order.id, payment.id);
      if (!paidResult.won) break;
      const { invoiceNumber, missingPieces } = paidResult;

      // Coupon usage is spent here — at confirmed payment, not order
      // creation — and atomically bounded by its own usage limit. Never
      // let this block or crash the rest of the handler (same fail-open
      // rule as every other side effect below): the payment is already
      // captured and paymentStatus is already "paid" at this point, so an
      // unhandled throw here would return a non-2xx response, Razorpay
      // would retry, and the retry's own idempotency pre-check above would
      // then skip the ENTIRE handler — permanently stranding this order
      // with no invoice, no stock decrement, no confirmation email.
      if (order.couponCode) {
        try {
          const counted = await incrementCouponUsage(order.couponCode);
          if (!counted) {
            console.warn(
              "[razorpay webhook] coupon usage limit already reached, not counted:",
              order.couponCode,
              order.orderNumber,
            );
            await alertAdminSuspiciousActivity({
              event: "Coupon redeemed past its usage limit",
              detail: `Order ${order.orderNumber} paid with coupon "${order.couponCode}", but the coupon's usage limit was already reached by other concurrent paid orders — this redemption's discount was still honored (payment already captured), just not counted toward the limit. Check /studio/coupons.`,
            }).catch((err) => {
              console.error("[razorpay webhook] over-redemption alert failed:", err);
            });
          }
        } catch (err) {
          console.error("[razorpay webhook] coupon usage increment failed:", err);
        }

        // Per-customer limit: priceCoupon's pre-payment check only sees
        // ALREADY-PAID redemptions, so it's TOCTOU-racy against two
        // concurrent checkouts by the same customer — both can pass before
        // either finishes paying. Detected here, after the fact, same
        // never-block-a-captured-payment rule as the global-limit check
        // above; just alerts an admin if this payment pushed the customer
        // over their own per-coupon cap.
        if (order.customerId) {
          try {
            const overage = await checkCouponPerCustomerOverage(order.customerId, order.couponCode);
            if (overage?.overLimit) {
              console.warn(
                "[razorpay webhook] coupon per-customer limit exceeded:",
                order.couponCode,
                order.orderNumber,
                overage,
              );
              await alertAdminSuspiciousActivity({
                event: "Coupon redeemed past its per-customer limit",
                detail: `Order ${order.orderNumber} paid with coupon "${order.couponCode}" — this customer has now paid for it ${overage.timesUsed} time(s), over their per-customer limit of ${overage.limit}. Almost certainly two concurrent checkouts racing past the pre-payment check. Each redemption's discount was already honored on its own order total/invoice and is not reversed. Check /studio/coupons and /studio/orders.`,
              }).catch((err) => {
                console.error("[razorpay webhook] per-customer overage alert failed:", err);
              });
            }
          } catch (err) {
            console.error("[razorpay webhook] coupon per-customer overage check failed:", err);
          }
        }
      }

      // Someone else's order has taken the pieces in between. The payment stands
      // either way, so a person has to sort it out: say so instead of letting
      // two orders quietly share one piece.
      if (missingPieces > 0) {
        await alertAdminSuspiciousActivity({
          event: "Paid order is short of stock",
          detail: `Order ${order.orderNumber} was paid after its stock hold had ended, and ${missingPieces} piece${missingPieces === 1 ? "" : "s"} of it had gone to someone else's order by then. Look at /studio/inventory: if a piece is free again (the other customer may not have paid), take one off there and send this order (if you cancel it after that, add the piece back there too). Otherwise restock, or cancel and refund it: /studio/orders/${order.orderNumber}.`,
        }).catch((err) => {
          console.error("[razorpay webhook] stock alert failed:", err);
        });
      }

      if (paidResult.wasCancelled) {
        await alertAdminSuspiciousActivity({
          event: "Payment received for a cancelled order",
          detail: `Order ${order.orderNumber} was cancelled before it was paid, and the customer's payment has now come through. It is open again and the customer has been sent a confirmation. Either send it, or cancel it again and refund it in Razorpay: /studio/orders/${order.orderNumber}.`,
        }).catch((err) => {
          console.error("[razorpay webhook] cancelled-order alert failed:", err);
        });
      }

      await clearPurchasedCartItems(order).catch((err) => {
        // Never let a cart-clear failure break payment processing
        console.error("[razorpay webhook] cart clear failed:", err);
      });

      // The order is already committed "paid" (markOrderPaid above) and
      // paymentStatus === "paid" is the webhook's own idempotency pre-check
      // at the top of this handler — so if anything in here throws
      // uncaught, Razorpay's at-least-once retry would re-deliver this same
      // event, hit that pre-check, and skip this whole block forever. Never
      // let a PDF-rendering hiccup or a malformed legacy address (isInterStateOrder
      // can throw on one) leave a real customer permanently without their
      // confirmation with no automatic recovery — catch it, alert an admin
      // with a concrete recovery path, and keep the webhook response 200.
      try {
        // `order` was read before it was marked paid — print what is true now.
        const invoiceData = buildInvoiceData({ ...order, paymentStatus: "paid" }, invoiceNumber);
        const pdfBuffer = await generateInvoicePdf(invoiceData);
        const pdfFilename = `${invoiceNumber.replace(/\//g, "-")}.pdf`;

        await sendEmail({
          to: order.email,
          subject: `Order Confirmed — ${order.orderNumber} | Aarna`,
          templateKey: "order_receipt",
          data: { order, invoiceNumber },
          attachments: [{ filename: pdfFilename, content: pdfBuffer }],
        });
      } catch (err) {
        console.error("[razorpay webhook] invoice generation/email failed:", err);
        await alertAdminSuspiciousActivity({
          event: "Order confirmation email failed to send",
          detail: `Order ${order.orderNumber} (${invoiceNumber}) was paid successfully but the invoice PDF/confirmation email failed: ${err instanceof Error ? err.message : String(err)}. This never retries automatically (the webhook's own idempotency check skips re-processing a paid order). Use "Resend confirmation email" on /studio/orders/${order.orderNumber} once the underlying issue is fixed.`,
        }).catch((alertErr) => {
          console.error("[razorpay webhook] failure alert itself failed:", alertErr);
        });
      }

      // WhatsApp order confirmation (opt-in gated; no-op until Interakt is live)
      await notifyWhatsApp({
        orderId: order.id,
        phone: order.phone,
        whatsappOptIn: order.whatsappOptIn,
        templateKey: "order_placed",
        bodyValues: [
          firstNameFromAddress(order.shippingAddress),
          order.orderNumber,
          rupees(order.total),
        ],
      });

      // Tell the admins if this was the customer's 4th order (email only —
      // no coupon is issued). Last on purpose, so it can never delay the
      // customer's own confirmation above; it never throws. Reached only by
      // the single webhook delivery that won markOrderPaid (a replay breaks
      // out earlier), so it fires at most once per order.
      await notifyIfFourthOrder(order.id);

      break;
    }

    case "payment.failed": {
      const payment = event.payload?.payment?.entity;
      if (!payment?.order_id) break;

      // Razorpay's own decline reason — log it, since without this the only
      // trace of a failed payment is "it failed", with no way to tell a
      // genuine card decline from a config problem on our side.
      console.warn(
        "[razorpay webhook] payment.failed:",
        payment.order_id,
        payment.error_code,
        payment.error_description,
      );

      // Nothing else on purpose: one declined try isn't the end of a checkout.
      // Razorpay lets the customer try again in the same window, and giving up
      // the order here put their piece back on sale while they were retrying —
      // someone else could buy it and both would have paid for it. The hold ends
      // when they close the window (releaseMyCheckoutHold), start again
      // (initCheckout), or CHECKOUT_HOLD_MINUTES pass. No email either: the
      // payment window has already told them.
      break;
    }

    case "refund.processed": {
      const refund = event.payload?.refund?.entity;
      if (!refund?.id || !refund?.payment_id) break;

      const result = await recordRefund({
        razorpayPaymentId: refund.payment_id,
        razorpayRefundId: refund.id,
        amountRefundedPaise: refund.amount,
        returnId: refund.notes?.returnId,
      });

      if (!result) {
        console.error(
          "[razorpay webhook] refund.processed — no order for payment",
          refund.payment_id,
        );
        break;
      }

      // Idempotency — already fully refunded means this is a webhook retry.
      if (result.isDuplicate) break;

      // Itemise the return-shipping deduction in the email. A lookup failure
      // must never stop the refund email, so it just falls back to no line.
      const returnShippingFee = await getReturnShippingFeeForRefund(refund.id).catch(
        () => 0,
      );

      await sendEmail({
        to: result.order.email,
        subject: `Refund Processed — ${result.order.orderNumber} | Aarna`,
        templateKey: "refund_processed",
        data: {
          order: result.order,
          refundAmount: refund.amount,
          returnShippingFee,
        },
      }).catch((err) => {
        console.error("[razorpay webhook] refund email failed:", err);
      });

      // WhatsApp refund confirmation (opt-in gated; no-op until Interakt is live)
      await notifyWhatsApp({
        orderId: result.order.id,
        phone: result.order.phone,
        whatsappOptIn: result.order.whatsappOptIn,
        templateKey: "refund_processed",
        bodyValues: [
          firstNameFromAddress(result.order.shippingAddress),
          rupees(refund.amount),
          result.order.orderNumber,
          "5–7 business days",
        ],
      });

      break;
    }

    default:
      break;
  }

  return NextResponse.json({ ok: true });
}
