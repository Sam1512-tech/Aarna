import type { Metadata } from "next";
import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import { ArrowRight, PackageOpen } from "lucide-react";
import { RateProductButton } from "@/components/storefront/rate-product-button";
import { ReturnExchangeItemButton } from "@/components/storefront/return-exchange-item-button";
import { getMyOrders, getMyReturns } from "@/lib/actions/account";
import { getReviewableItems } from "@/lib/actions/reviews";
import { isCourierName } from "@/lib/orders/shipping-rules";
import { isManualShipmentRef, MANUAL_SHIPMENT_PREFIX } from "@/lib/returns/manual-shipment";
import { paidPerItem } from "@/lib/returns/paid-amount";
import { formatINR } from "@/lib/utils";

const RETURN_WINDOW_DAYS = 3;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const metadata: Metadata = {
  title: "Your orders",
};

const PAYMENT_LABEL: Record<string, string> = {
  pending: "Payment pending",
  paid: "Paid",
  failed: "Payment failed",
  refunded: "Refunded",
  partially_refunded: "Partially refunded",
  cod_pending: "Cash on Delivery",
};

const FULFILLMENT_LABEL: Record<string, string> = {
  pending: "Preparing",
  processing: "Processing",
  shipped: "Shipped",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  cancelled: "Cancelled",
  returned: "Returned",
};

function fmtDate(d: Date | string | null) {
  if (!d) return "";
  const dt = typeof d === "string" ? new Date(d) : d;
  return dt.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });
}

export default async function AccountOrdersPage() {
  const [orders, reviewableItems, existingReturns] = await Promise.all([
    getMyOrders().catch((err) => {
      unstable_rethrow(err); // Next's own signals pass through
      console.error("[account orders] load failed:", err);
      return null;
    }),
    getReviewableItems().catch(() => []),
    getMyReturns().catch(() => []),
  ]);

  if (orders === null) {
    return (
      <OrdersMessage
        title="Your orders didn't load"
        text="Something went wrong on our side. Your orders are safe — please try again."
        action={{ href: "/account/orders", label: "Try again" }}
      />
    );
  }
  if (orders.length === 0) {
    return (
      <OrdersMessage
        title="No orders yet"
        text="Pieces you order will live here — with tracking, invoices, and returns."
        action={{ href: "/shop", label: "Enter the wardrobe" }}
      />
    );
  }

  const paid = await paidPerItem(orders);
  const reviewableByItemId = new Map(
    reviewableItems.map((r) => [r.orderItemId, r]),
  );

  // Match by (orderNumber + productTitle + variantLabel) — same shape the
  // returns page uses; getMyReturns() doesn't expose the raw orderItemId.
  const alreadyRequested = new Set(
    existingReturns.map(
      (r) => `${r.orderNumber}|${r.productTitle}|${r.variantLabel ?? ""}`,
    ),
  );

  // Server component — Date.now() at request time is intentional and stable
  // for this render. react-hooks/purity targets client hooks.
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  // Mirrors getReturnableItems()'s deliveredAt ?? placedAt convention — a slow
  // delivery could otherwise sit outside a placedAt-measured window while
  // requestReturn's own deliveredAt-based check would still allow it.
  function isWithinWindow(
    deliveredAt: Date | string | null,
    placedAt: Date | string | null,
  ): boolean {
    const reference = deliveredAt ?? placedAt;
    if (!reference) return false;
    const t =
      typeof reference === "string"
        ? new Date(reference).getTime()
        : reference.getTime();
    return (now - t) / MS_PER_DAY <= RETURN_WINDOW_DAYS;
  }

  return (
    <div>
      <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
        Your orders · {orders.length}
      </p>
      <ul className="mt-5 space-y-4">
        {orders.map((order) => {
          const created = fmtDate(order.createdAt);
          const payLabel =
            PAYMENT_LABEL[order.paymentStatus] ?? order.paymentStatus;
          const fulLabel =
            FULFILLMENT_LABEL[order.fulfillmentStatus] ??
            order.fulfillmentStatus;

          return (
            <li
              key={order.id}
              className="rounded-2xl border border-cocoa/12 bg-cream shadow-[0_10px_28px_rgba(43,38,35,0.04)]"
            >
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-cocoa/10 px-5 py-4">
                <div>
                  <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
                    Order · {order.orderNumber}
                  </p>
                  <p className="mt-1 text-sm text-charcoal/75">
                    Placed {created}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill
                    label={payLabel}
                    tone={
                      order.paymentStatus === "paid"
                        ? "ok"
                        : order.paymentStatus === "failed"
                          ? "bad"
                          : "muted"
                    }
                  />
                  <StatusPill
                    label={fulLabel}
                    tone={
                      order.fulfillmentStatus === "delivered"
                        ? "ok"
                        : order.fulfillmentStatus === "cancelled"
                          ? "bad"
                          : "muted"
                    }
                  />
                </div>
              </div>

              <ul className="divide-y divide-cocoa/8 px-5 py-1">
                {order.items.map((it) => {
                  const reviewable = reviewableByItemId.get(it.id);
                  const key = `${order.orderNumber}|${it.productTitleSnapshot}|${it.variantLabelSnapshot ?? ""}`;
                  const returnable =
                    order.fulfillmentStatus === "delivered" &&
                    isWithinWindow(order.deliveredAt, order.placedAt) &&
                    !alreadyRequested.has(key);
                  return (
                    <li
                      key={it.id}
                      className="flex flex-wrap items-center justify-between gap-4 py-3 text-sm"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-display text-base text-maroon">
                          {it.productTitleSnapshot}
                        </p>
                        {it.variantLabelSnapshot ? (
                          <p className="text-xs text-charcoal/55">
                            {it.variantLabelSnapshot} · qty{" "}
                            {it.quantity}
                          </p>
                        ) : (
                          <p className="text-xs text-charcoal/55">
                            Qty {it.quantity}
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-3">
                        {returnable ? (
                          <ReturnExchangeItemButton
                            item={{
                              orderItemId: it.id,
                              orderNumber: order.orderNumber,
                              productId: it.productId,
                              variantId: it.variantId,
                              productTitle: it.productTitleSnapshot,
                              variantLabel: it.variantLabelSnapshot,
                              quantity: it.quantity,
                              paidAmount: paid.get(it.id) ?? it.lineTotal,
                              paymentMethod: order.paymentMethod,
                            }}
                          />
                        ) : null}
                        {reviewable ? (
                          <RateProductButton
                            orderItemId={reviewable.orderItemId}
                            productTitle={reviewable.productTitle}
                            existingReview={reviewable.existingReview}
                          />
                        ) : null}
                        <p className="text-charcoal">
                          {formatINR(it.lineTotal)}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-cocoa/10 px-5 py-4">
                <div className="text-sm">
                  <span className="text-charcoal/55">Total </span>
                  <span className="font-display text-lg text-maroon">
                    {formatINR(order.total)}
                  </span>
                </div>
                {order.awbNumber && order.awbNumber !== "PENDING" ? (
                  isManualShipmentRef(order.awbNumber) || isCourierName(order.awbNumber) ? (
                    <span className="text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
                      Shipped · {order.awbNumber.replace(MANUAL_SHIPMENT_PREFIX, "")}
                    </span>
                  ) : (
                    <Link
                      href={`https://www.delhivery.com/track-v2/package/${encodeURIComponent(order.awbNumber)}`}
                      target="_blank"
                      rel="noopener"
                      className="soft-link text-[11px] font-bold uppercase tracking-[0.18em] text-cocoa"
                    >
                      Track shipment
                    </Link>
                  )
                ) : order.fulfillmentStatus === "cancelled" ? null : (
                  <span className="text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/40">
                    Tracking soon
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function StatusPill({
  label,
  tone,
}: {
  label: string;
  tone: "ok" | "bad" | "muted";
}) {
  const cls =
    tone === "ok"
      ? "border-cocoa/25 bg-cocoa/8 text-cocoa"
      : tone === "bad"
        ? "border-burnt-red/25 bg-burnt-red/8 text-burnt-red"
        : "border-cocoa/15 bg-cream text-charcoal/60";
  return (
    <span
      className={`rounded-full border px-3 py-1 text-[10px] font-medium uppercase tracking-[0.16em] ${cls}`}
    >
      {label}
    </span>
  );
}

/** Shown in place of the list: no orders yet, or they couldn't be loaded. */
function OrdersMessage({
  title,
  text,
  action,
}: {
  title: string;
  text: string;
  action: { href: string; label: string };
}) {
  return (
    <div className="flex flex-col items-center px-4 py-14 text-center">
      <span className="inline-flex h-16 w-16 items-center justify-center rounded-full border border-cocoa/20 text-cocoa">
        <PackageOpen className="h-6 w-6" aria-hidden="true" />
      </span>
      <h2 className="mt-6 font-display text-[32px] leading-[1.1] text-maroon md:text-4xl">
        {title}
      </h2>
      <p className="mt-3 max-w-sm text-sm leading-7 text-charcoal/60">
        {text}
      </p>
      <Link
        href={action.href}
        className="mt-7 inline-flex items-center gap-2 border border-cocoa/24 bg-cream px-7 py-3 text-[11px] font-bold uppercase tracking-[0.24em] text-cocoa shadow-[0_14px_34px_rgba(140,106,90,0.14)] transition duration-1000 hover:bg-cocoa/12"
      >
        {action.label}
        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </Link>
    </div>
  );
}
