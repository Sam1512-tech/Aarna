"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Truck, Package, FileDown, Mail, RefreshCw, Banknote } from "lucide-react";
import { StatusPill } from "@/components/admin/admin-primitives";
import { ShipOrderManuallyTrigger } from "@/components/admin/ship-order-manually-trigger";
import {
  attachAwbNumber,
  clearShipmentClaim,
  createDelhiveryShipment,
  markCodCollected,
  undoCodCollected,
  resendOrderConfirmationEmail,
  updateOrderFulfillmentStatus,
} from "@/lib/actions/admin/orders";
import { formatINR } from "@/lib/utils";
import { actionErrorMessage } from "@/lib/action-error";
import { optimizedImageUrl } from "@/lib/media";
import { isCalledOff, refundNote } from "@/lib/orders/called-off";
import { whyCashCantBeMarked, whyCashCantBeUndone } from "@/lib/orders/cod-cash";
import { isDelhiveryWaybill, whyNoNewShipment, whyNotAttachable } from "@/lib/orders/shipping-rules";

type FulfillmentStatus =
  | "pending"
  | "processing"
  | "shipped"
  | "out_for_delivery"
  | "delivered"
  | "cancelled"
  | "returned";

// Mirrors FORWARD_TRANSITIONS in lib/orders/fulfillment-transitions.ts — the
// dropdown must only ever offer moves the server will actually accept.
// "returned" isn't reachable from here at all (it flows through the returns
// table). "shipped" -> "delivered" directly (skipping "out_for_delivery") is
// included so an admin can correct a stuck order by hand — e.g. a customer
// calls to confirm delivery but the courier's own "out for delivery" webhook
// never reached us either — without needing dev intervention.
const FORWARD_TRANSITIONS: Record<FulfillmentStatus, FulfillmentStatus[]> = {
  pending: ["processing", "cancelled"],
  processing: ["shipped", "cancelled"],
  shipped: ["out_for_delivery", "delivered"],
  out_for_delivery: ["delivered"],
  delivered: [],
  cancelled: [],
  returned: [],
};

interface OrderItem {
  id: string;
  variantId: string;
  productTitle: string;
  variantLabel: string | null;
  sku: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  imageUrl: string | null;
}

interface Order {
  id: string;
  orderNumber: string;
  paymentStatus: string;
  paymentMethod: "prepaid" | "cod";
  fulfillmentStatus: FulfillmentStatus;
  awbNumber: string | null;
  subtotal: number;
  shippingFee: number;
  codFee: number;
  discount: number;
  total: number;
  couponCode: string | null;
  email: string;
  phone: string;
  gstNumber: string | null;
  shippingAddress: unknown;
  billingAddress: unknown;
  invoiceNumber: string | null;
  items: OrderItem[];
  creditNotes: CreditNote[];
  /** This is the customer's 4th counted order (lib/loyalty/fourth-order.ts). */
  isFourthOrder?: boolean;
}

interface CreditNote {
  id: string;
  creditNoteNumber: string;
  refundedAmount: number;
  createdAt: string;
  needsReview: boolean;
}

interface Address {
  fullName?: string;
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  pincode?: string;
  phone?: string;
}

function toneForFulfillment(s: FulfillmentStatus) {
  if (s === "delivered") return "ok" as const;
  if (s === "cancelled" || s === "returned") return "bad" as const;
  if (s === "shipped" || s === "out_for_delivery") return "warn" as const;
  return "muted" as const;
}

export function OrderDetailView({
  order: initial,
  delhiveryMayRefuse = null,
}: {
  order: Order;
  /** What Delhivery says it doesn't do at this order's pincode. */
  delhiveryMayRefuse?: "delivery" | "cash" | null;
}) {
  const router = useRouter();
  const [order, setOrder] = useState(initial);
  // Every refresh of the page brings a new `initial`. Take it over, so what's
  // shown is always the saved order. Done while rendering, same as
  // ReturnStatusSelect.
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial !== prevInitial) {
    setPrevInitial(initial);
    setOrder(initial);
  }
  // "PENDING" is an internal sentinel (createDelhiveryShipment's in-flight
  // claim), never a real AWB to show/resubmit — start the input blank for
  // that case rather than literally pre-filling the word "PENDING".
  const [awbInput, setAwbInput] = useState(
    order.awbNumber && order.awbNumber !== "PENDING" ? order.awbNumber : "",
  );
  // Separate from the normal "attach" flow — only reachable once a real AWB
  // already exists, and only after an explicit confirmation. See
  // handleAttachAwb / lib/actions/admin/orders.ts's attachAwbNumber for why
  // this can't just be the same button: silently overwriting an existing
  // AWB is exactly the bug that corrupted AARNA-001034's awb_number into
  // two waybills concatenated together.
  const [replacingAwb, setReplacingAwb] = useState(false);
  // One message at a time, shown where the action that produced it lives. The
  // Shipment card's own actions (create shipment, attach / replace AWB) report
  // inside that card, right under the button — not at the very bottom of the
  // sidebar, below the Invoice and Credit Notes cards, where an admin who has
  // just clicked "create shipment" would never look (the sidebar is sticky, so
  // that spot can sit below the fold). Every other action still reports at the
  // bottom of the sidebar, as before.
  const [message, setMessage] = useState<{
    text: string;
    isError: boolean;
    area: "shipment" | "page";
  } | null>(null);
  const [pending, startTransition] = useTransition();
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [askingAboutCash, setAskingAboutCash] = useState(false);
  const [confirmingNotBooked, setConfirmingNotBooked] = useState(false);
  const [confirmingCash, setConfirmingCash] = useState<"paid" | "not paid" | null>(null);

  const hasRealAwb = !!order.awbNumber && order.awbNumber !== "PENDING";
  // A manually-recorded shipment (order.ship_manually — e.g. handed to
  // Porter, or hand-delivered) reuses the same awbNumber column tagged with
  // this prefix, same convention as returns' outboundAwb. Stripped for
  // display so the admin sees the carrier they typed, not the raw tag.
  const isManualAwb = !!order.awbNumber?.startsWith("MANUAL:");
  const awbDisplay = isManualAwb
    ? order.awbNumber!.slice("MANUAL:".length)
    : order.awbNumber;

  const shipping = order.shippingAddress as Address | null;

  // The same rules the server actions enforce (lib/orders/shipping-rules.ts).
  const shipmentReason = whyNoNewShipment(order);
  const canCreateShipment = shipmentReason === null;
  const canAttachAwb = whyNotAttachable(order) === null;

  const calledOff = isCalledOff(order.fulfillmentStatus);
  const refund = refundNote(order);
  const cashDue =
    order.paymentMethod === "cod" && order.paymentStatus === "cod_pending";

  function announce(
    msg: string,
    isError = false,
    area: "shipment" | "page" = "page",
  ) {
    setMessage({ text: msg, isError, area });
  }

  // An action is usually refused because the order changed since this page
  // loaded, so load it again along with saying why. Not when the server gave no
  // reason: with the connection down, a refresh replaces the page with the
  // browser's offline one and takes the message with it.
  function announceError(err: unknown, fallback: string, area: "shipment" | "page" = "page") {
    const reason = actionErrorMessage(err, "");
    announce(reason || fallback, true, area);
    if (reason) router.refresh();
  }

  function handleStatusChange(next: FulfillmentStatus) {
    if (next === order.fulfillmentStatus) return;
    // Cancelling can't be undone, and the customer's money needs a decision.
    if (next === "cancelled") {
      setConfirmingCancel(true);
      return;
    }
    // Only Delhivery's own delivered update marks the cash as collected. Set by
    // hand, the order would stay unpaid until somebody noticed.
    if (next === "delivered" && cashDue) {
      setAskingAboutCash(true);
      return;
    }
    saveStatus(next);
  }

  function saveStatus(next: FulfillmentStatus, cashCollected = false) {
    startTransition(async () => {
      try {
        const updated = await updateOrderFulfillmentStatus(order.id, next, { cashCollected });
        setOrder((o) => ({
          ...o,
          fulfillmentStatus: updated.fulfillmentStatus,
          paymentStatus: updated.paymentStatus,
        }));
        announce(
          `Status set to ${next.replace(/_/g, " ")}${cashCollected && updated.paymentStatus === "paid" ? " and the cash marked as collected" : ""}.`,
        );
      } catch (err) {
        announceError(err, "Couldn't update status");
      }
      setConfirmingCancel(false);
      setAskingAboutCash(false);
    });
  }

  function handleAttachAwb(replace: boolean) {
    const trimmed = awbInput.trim();
    if (!trimmed) return;
    if (replace) {
      const confirmed = window.confirm(
        `Replace the existing AWB (${order.awbNumber}) with "${trimmed}"? This only updates Aarna's record — it does not cancel any real shipment already booked with Delhivery under the old AWB.`,
      );
      if (!confirmed) return;
    }
    startTransition(async () => {
      try {
        const updated = await attachAwbNumber(order.id, trimmed, { replace });
        setOrder((o) => ({
          ...o,
          awbNumber: updated.awbNumber ?? trimmed,
          fulfillmentStatus:
            updated.fulfillmentStatus as FulfillmentStatus,
        }));
        setReplacingAwb(false);
        announce(
          `AWB ${replace ? "replaced" : "attached"}${updated.fulfillmentStatus === "shipped" ? " · status → shipped" : ""}.`,
          false,
          "shipment",
        );
      } catch (err) {
        announceError(err, "Couldn't attach AWB", "shipment");
      }
    });
  }

  function handleNotBooked() {
    startTransition(async () => {
      try {
        const updated = await clearShipmentClaim(order.id);
        setOrder((o) => ({ ...o, awbNumber: updated.awbNumber }));
        announce("You can create the shipment again now.", false, "shipment");
      } catch (err) {
        announceError(err, "Couldn't clear it", "shipment");
      }
      setConfirmingNotBooked(false);
    });
  }

  function handleCreateShipment() {
    if (!canCreateShipment) return;
    startTransition(async () => {
      try {
        const updated = await createDelhiveryShipment(order.id);
        setOrder((o) => ({
          ...o,
          awbNumber: updated.awbNumber ?? o.awbNumber,
          fulfillmentStatus:
            (updated.fulfillmentStatus as FulfillmentStatus) ??
            o.fulfillmentStatus,
        }));
        if (updated.awbNumber) setAwbInput(updated.awbNumber);
        announce(
          "Shipment created — AWB saved and order moved to shipped.",
          false,
          "shipment",
        );
      } catch (err) {
        announceError(err, "Couldn't create shipment", "shipment");
      }
    });
  }

  // ShipOrderManuallyTrigger shows its own errors; once recorded, the form goes
  // away with the rest of the "not shipped yet" controls.
  function handleManualShipmentRecorded(updated: {
    awbNumber: string | null;
    fulfillmentStatus: FulfillmentStatus;
  }) {
    setOrder((o) => ({
      ...o,
      awbNumber: updated.awbNumber,
      fulfillmentStatus: updated.fulfillmentStatus,
    }));
    announce("Shipment recorded — order moved to shipped.", false, "shipment");
  }

  // Delhivery's delivered update marks the cash by itself (applyDelhiveryStatus).
  // This is for the rest: a customer who paid before the parcel arrived, "Not
  // yet" to the question asked when an order is set to delivered by hand, or a
  // courier mis-scan.
  const delivered = order.fulfillmentStatus === "delivered";
  const cashProblem = whyCashCantBeMarked(order);
  const canMarkCodCollected = cashProblem === null;
  const undoProblem = whyCashCantBeUndone(order);
  const canUndoCash = undoProblem === null;

  function handleMarkCodCollected() {
    startTransition(async () => {
      try {
        const { awbNumber } = await markCodCollected(order.id);
        setOrder((o) => ({ ...o, paymentStatus: "paid", awbNumber }));
        announce("Cash collection confirmed — order marked paid.");
      } catch (err) {
        announceError(err, "Couldn't confirm cash collection");
      }
      setConfirmingCash(null);
    });
  }

  function handleUndoCash() {
    startTransition(async () => {
      try {
        await undoCodCollected(order.id);
        setOrder((o) => ({ ...o, paymentStatus: "cod_pending" }));
        announce("Order marked as not paid.");
      } catch (err) {
        announceError(err, "Couldn't mark it as not paid");
      }
      setConfirmingCash(null);
    });
  }

  function handleResendConfirmation() {
    startTransition(async () => {
      try {
        await resendOrderConfirmationEmail(order.id);
        announce(`Confirmation email resent to ${order.email}.`);
      } catch (err) {
        announceError(err, "Couldn't resend confirmation email");
      }
    });
  }

  // Mirrors resendOrderConfirmationEmail's own server-side gate exactly — a
  // COD order is fully invoiced at cod_pending (no payment.captured webhook
  // to wait behind), so it's eligible for a resend the same as
  // paid/partially_refunded.
  const canResendConfirmation =
    (order.paymentStatus === "paid" ||
      order.paymentStatus === "partially_refunded" ||
      (order.paymentMethod === "cod" && order.paymentStatus === "cod_pending")) &&
    !calledOff &&
    Boolean(order.invoiceNumber);

  return (
    <div className="mt-6 grid gap-6 lg:grid-cols-[1.55fr_0.9fr]">
      {/* Items + address column */}
      <div className="space-y-6">
        {calledOff && refund.due ? (
          <Card>
            <div className="flex flex-wrap items-center gap-3">
              <StatusPill label="refund due" tone="bad" />
              <p className="text-sm text-charcoal/80">
                {refund.text}{" "}
                {order.paymentMethod === "cod"
                  ? "Once you've sent it, press “not paid, or money sent back” under Cash on Delivery."
                  : "This note goes away once the refund is done."}
              </p>
            </div>
          </Card>
        ) : null}
        {order.isFourthOrder ? (
          <Card>
            <div className="flex flex-wrap items-center gap-3">
              <StatusPill label="customer's 4th order" tone="ok" />
              <p className="text-sm text-charcoal/80">
                Nothing has been sent to them. Whether they get a coupon, and
                what kind, is your call —{" "}
                <Link
                  href={`/studio/customers?filter=reached&search=${encodeURIComponent(order.email)}`}
                  className="soft-link text-cocoa"
                >
                  see their order history
                </Link>
                .
              </p>
            </div>
          </Card>
        ) : null}
        <Card>
          <SectionTitle>Items</SectionTitle>
          <ul className="mt-4 divide-y divide-cocoa/10">
            {order.items.map((item) => (
              <li
                key={item.id}
                className="flex items-center gap-4 py-4 first:pt-0 last:pb-0"
              >
                <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg bg-cocoa/6">
                  {item.imageUrl ? (
                    <Image
                      src={optimizedImageUrl(item.imageUrl)}
                      alt={item.productTitle}
                      fill
                      sizes="64px"
                      className="object-cover"
                    />
                  ) : (
                    <Package
                      className="absolute inset-0 m-auto h-5 w-5 text-cocoa/40"
                      aria-hidden="true"
                    />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-charcoal">
                    {item.productTitle}
                  </p>
                  <p className="text-xs text-charcoal/55">
                    {item.variantLabel ? `${item.variantLabel} · ` : ""}
                    SKU {item.sku} · qty {item.quantity}
                  </p>
                </div>
                <div className="text-right text-sm tabular-nums">
                  <p className="font-medium text-charcoal">
                    {formatINR(item.lineTotal)}
                  </p>
                  <p className="text-xs text-charcoal/50">
                    {formatINR(item.unitPrice)} × {item.quantity}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </Card>

        <Card>
          <SectionTitle>Delivery address</SectionTitle>
          {shipping ? (
            <address className="mt-3 not-italic text-sm leading-6 text-charcoal/80">
              {shipping.fullName ? (
                <p className="font-medium text-charcoal">
                  {shipping.fullName}
                </p>
              ) : null}
              {shipping.line1 ? <p>{shipping.line1}</p> : null}
              {shipping.line2 ? <p>{shipping.line2}</p> : null}
              {shipping.city || shipping.state || shipping.pincode ? (
                <p>
                  {[shipping.city, shipping.state, shipping.pincode]
                    .filter(Boolean)
                    .join(", ")}
                </p>
              ) : null}
              {shipping.phone ? (
                <p className="mt-2 text-charcoal/60">tel {shipping.phone}</p>
              ) : null}
            </address>
          ) : (
            <p className="mt-2 text-sm text-charcoal/50">
              No shipping address on file.
            </p>
          )}
          <p className="mt-3 text-xs text-charcoal/55">
            {order.email}
            {order.phone ? ` · ${order.phone}` : ""}
          </p>
        </Card>

        <Card>
          <SectionTitle>Payment</SectionTitle>
          <div className="mt-4 grid gap-3 text-sm">
            <Row label="Subtotal" value={formatINR(order.subtotal)} />
            {order.discount > 0 ? (
              <Row
                label={`discount${order.couponCode ? ` (${order.couponCode})` : ""}`}
                value={`− ${formatINR(order.discount)}`}
              />
            ) : null}
            <Row label="Shipping" value={formatINR(order.shippingFee)} />
            {order.codFee > 0 ? (
              <Row label="Cash on Delivery fee" value={formatINR(order.codFee)} />
            ) : null}
            <div className="mt-1 border-t border-cocoa/10 pt-3">
              <Row label="Total" value={formatINR(order.total)} strong />
            </div>
            <p className="mt-1 text-xs text-charcoal/55">
              {order.paymentMethod === "cod" ? "Cash on Delivery" : "Paid online"} · status ·{" "}
              {order.paymentStatus}
              {order.invoiceNumber ? ` · invoice ${order.invoiceNumber}` : ""}
            </p>
            {order.gstNumber ? (
              <p className="text-xs text-charcoal/55">
                buyer GSTIN · <span className="font-mono">{order.gstNumber}</span>
              </p>
            ) : null}
          </div>
        </Card>
      </div>

      {/* Actions column */}
      <aside className="space-y-6 lg:sticky lg:top-6 lg:self-start">
        <Card>
          <div className="flex items-center justify-between">
            <SectionTitle>Fulfillment</SectionTitle>
            <StatusPill
              label={order.fulfillmentStatus.replace(/_/g, " ")}
              tone={toneForFulfillment(order.fulfillmentStatus)}
            />
          </div>

          <label className="mt-4 block">
            <span className="block text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
              set status
            </span>
            <select
              value={order.fulfillmentStatus}
              onChange={(e) =>
                handleStatusChange(e.target.value as FulfillmentStatus)
              }
              disabled={pending || FORWARD_TRANSITIONS[order.fulfillmentStatus].length === 0}
              className="mt-1.5 block w-full rounded-xl border border-cocoa/20 bg-cream px-4 py-2.5 text-sm text-charcoal outline-none transition duration-500 focus:border-cocoa disabled:opacity-60"
            >
              <option value={order.fulfillmentStatus}>
                {order.fulfillmentStatus.replaceAll("_", " ")}
              </option>
              {FORWARD_TRANSITIONS[order.fulfillmentStatus].map((s) => (
                <option key={s} value={s}>
                  {s.replaceAll("_", " ")}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-charcoal/50">
              {FORWARD_TRANSITIONS[order.fulfillmentStatus].length === 0
                ? "This is a final status — nothing to move it to from here."
                : "Only shows moves that are actually valid from here."}
              {FORWARD_TRANSITIONS[order.fulfillmentStatus].includes("delivered") &&
              !isDelhiveryWaybill(order.awbNumber)
                ? " Setting it to delivered tells the customer on WhatsApp, if they get our updates there."
                : null}
            </p>
          </label>
          {confirmingCancel &&
          FORWARD_TRANSITIONS[order.fulfillmentStatus].includes("cancelled") ? (
            <div className="mt-3 rounded-xl border border-cocoa/16 bg-cream px-4 py-4">
              <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
                Cancel this order
              </p>
              <p className="mt-1 text-xs leading-5 text-charcoal/60">
                The pieces held for it go back on sale. The customer isn&apos;t
                told automatically, and this can&apos;t be undone.
              </p>
              <p
                className={`mt-2 text-xs leading-5 ${refund.due ? "text-burnt-red" : "text-charcoal/60"}`}
              >
                {refund.due ? "Cancelling doesn't refund the customer. " : ""}
                {refund.text}
              </p>
              <div className="mt-3 flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => saveStatus("cancelled")}
                  disabled={pending}
                  className="inline-flex items-center gap-2 rounded-2xl bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.24em] text-cream shadow-[0_18px_40px_rgba(43,38,35,0.14)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-50"
                >
                  {pending ? "Cancelling…" : "Cancel order"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingCancel(false)}
                  disabled={pending}
                  className="text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55 hover:text-cocoa disabled:opacity-50"
                >
                  Keep order
                </button>
              </div>
            </div>
          ) : null}
          {askingAboutCash &&
          cashDue &&
          FORWARD_TRANSITIONS[order.fulfillmentStatus].includes("delivered") ? (
            <div className="mt-3 rounded-xl border border-cocoa/16 bg-cream px-4 py-4">
              <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
                Was the cash collected?
              </p>
              <p className="mt-1 text-xs leading-5 text-charcoal/60">
                {formatINR(order.total)}{" "}
                was due on delivery. Both answers set the order to delivered, and
                that can&apos;t be undone. Yes also marks it paid. If not yet, press
                &ldquo;mark cash collected&rdquo; below once you have it.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => saveStatus("delivered", true)}
                  disabled={pending}
                  className="inline-flex items-center gap-2 whitespace-nowrap rounded-2xl bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.24em] text-cream shadow-[0_18px_40px_rgba(43,38,35,0.14)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-50"
                >
                  {pending ? "Saving…" : "Yes, collected"}
                </button>
                <button
                  type="button"
                  onClick={() => saveStatus("delivered")}
                  disabled={pending}
                  className="inline-flex items-center whitespace-nowrap rounded-full border border-cocoa/22 bg-cream px-4 py-2 text-[11px] font-medium uppercase tracking-[0.18em] text-cocoa transition duration-500 hover:border-cocoa disabled:opacity-50"
                >
                  Not yet
                </button>
                <button
                  type="button"
                  onClick={() => setAskingAboutCash(false)}
                  disabled={pending}
                  className="whitespace-nowrap text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55 hover:text-cocoa disabled:opacity-50"
                >
                  Go back
                </button>
              </div>
            </div>
          ) : null}
        </Card>

        <Card>
          <SectionTitle>Shipment</SectionTitle>
          {delhiveryMayRefuse && canCreateShipment ? (
            <p className="mt-2 text-xs text-burnt-red">
              Delhivery may not{" "}
              {delhiveryMayRefuse === "cash" ? "collect cash at" : "deliver to"}{" "}
              pincode {shipping?.pincode}. Try &ldquo;create shipment&rdquo;
              once. If it fails, send the order another way and record it under
              &ldquo;Shipped a different way?&rdquo; below.
              {cashDue
                ? ` ${formatINR(order.total)} still has to be collected from the customer.`
                : null}
            </p>
          ) : null}
          <button
            type="button"
            onClick={handleCreateShipment}
            disabled={!canCreateShipment || pending}
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-full bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cream shadow-[0_10px_28px_rgba(140,106,90,0.22)] transition duration-500 hover:bg-cocoa/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Truck className="h-3.5 w-3.5" aria-hidden="true" />
            {pending ? "working…" : "create shipment"}
          </button>
          {message?.area === "shipment" ? (
            <ActionMessage
              className="mt-2"
              text={message.text}
              isError={message.isError}
            />
          ) : null}
          {shipmentReason ? (
            <p className="mt-2 text-xs text-charcoal/55">{shipmentReason}</p>
          ) : (
            <p className="mt-2 text-xs text-charcoal/55">
              Books a Delhivery pickup, saves the AWB, moves the order to
              shipped.
            </p>
          )}
          {order.awbNumber !== "PENDING" || !canAttachAwb ? null : confirmingNotBooked ? (
            <div className="mt-3 rounded-xl border border-cocoa/16 bg-cream px-4 py-4">
              <p className="text-xs leading-5 text-charcoal/60">
                Only if you looked in Delhivery&apos;s panel and this order
                isn&apos;t there. If it is, creating it again sends a second
                parcel.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleNotBooked}
                  disabled={pending}
                  className="inline-flex items-center gap-2 whitespace-nowrap rounded-2xl bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.24em] text-cream shadow-[0_18px_40px_rgba(43,38,35,0.14)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-50"
                >
                  {pending ? "working…" : "It isn't there"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingNotBooked(false)}
                  disabled={pending}
                  className="whitespace-nowrap text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55 hover:text-cocoa disabled:opacity-50"
                >
                  Go back
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmingNotBooked(true)}
              className="soft-link mt-2 text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55"
            >
              It isn&apos;t in Delhivery&apos;s panel…
            </button>
          )}

          {hasRealAwb || canAttachAwb ? (
            <div className="mt-5 border-t border-cocoa/10 pt-4">
              {hasRealAwb && !(replacingAwb && canAttachAwb) ? (
                <>
                  <span className="block text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
                    {isManualAwb ? "shipped via" : "awb number"}
                  </span>
                  <p className="mt-1.5 rounded-xl border border-cocoa/20 bg-cocoa/5 px-4 py-2.5 text-sm text-charcoal">
                    {awbDisplay}
                  </p>
                  {canAttachAwb ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setAwbInput("");
                          setReplacingAwb(true);
                        }}
                        className="soft-link mt-2 text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55"
                      >
                        Replace shipment…
                      </button>
                      <p className="mt-1 text-xs text-charcoal/50">
                        {isManualAwb
                          ? "A shipment is already recorded. Only replace it to correct a mistake."
                          : "A shipment is already attached. Only replace it to correct a mistake — this doesn't cancel any real shipment already booked with Delhivery under the old AWB."}
                      </p>
                    </>
                  ) : null}
                </>
              ) : canAttachAwb ? (
                <label className="block">
                  <span className="block text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
                    {replacingAwb ? "new awb number" : "awb number"}
                  </span>
                  {replacingAwb ? (
                    <p className="mt-1 text-xs text-burnt-red">
                      Replacing the existing {isManualAwb ? "record" : "AWB"} (
                      {awbDisplay}) — updates Aarna&apos;s record only.
                    </p>
                  ) : null}
                  <div className="mt-1.5 grid grid-cols-[1fr_auto] gap-2">
                    <input
                      value={awbInput}
                      onChange={(e) => setAwbInput(e.target.value)}
                      placeholder="Paste AWB from Delhivery"
                      className="min-w-0 rounded-xl border border-cocoa/20 bg-cream px-4 py-2.5 text-sm text-charcoal outline-none transition duration-500 focus:border-cocoa"
                    />
                    <button
                      type="button"
                      onClick={() => handleAttachAwb(replacingAwb)}
                      disabled={
                        pending ||
                        awbInput.trim().length === 0 ||
                        (!replacingAwb && awbInput.trim() === order.awbNumber)
                      }
                      className="rounded-full border border-cocoa/22 bg-cream px-4 text-[11px] font-medium uppercase tracking-[0.18em] text-cocoa transition duration-500 hover:border-cocoa disabled:opacity-50"
                    >
                      {replacingAwb ? "replace" : "attach"}
                    </button>
                  </div>
                  {replacingAwb ? (
                    <button
                      type="button"
                      onClick={() => {
                        setReplacingAwb(false);
                        setAwbInput("");
                      }}
                      className="mt-2 text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/45 transition duration-500 hover:text-charcoal/70"
                    >
                      cancel
                    </button>
                  ) : (
                    <p className="mt-1 text-xs text-charcoal/50">
                      Only for a parcel booked in Delhivery&apos;s panel.
                      Auto-advances to shipped when currently processing.
                    </p>
                  )}
                </label>
              ) : null}
              {canCreateShipment ? (
                <ShipOrderManuallyTrigger
                  orderId={order.id}
                  onRecorded={handleManualShipmentRecorded}
                  onRefused={() => router.refresh()}
                />
              ) : null}
            </div>
          ) : null}
        </Card>

        {order.paymentMethod === "cod" ? (
          <Card>
            <SectionTitle>Cash on Delivery</SectionTitle>
            <button
              type="button"
              onClick={() =>
                delivered ? handleMarkCodCollected() : setConfirmingCash("paid")
              }
              disabled={!canMarkCodCollected || pending}
              className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-full bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cream shadow-[0_10px_28px_rgba(140,106,90,0.22)] transition duration-500 hover:bg-cocoa/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Banknote className="h-3.5 w-3.5" aria-hidden="true" />
              {pending ? "working…" : "mark cash collected"}
            </button>
            <p className="mt-2 text-xs text-charcoal/55">
              {order.paymentStatus === "paid" && !calledOff
                ? delivered
                  ? "Already confirmed — cash collection is marked paid."
                  : `Paid before delivery. ${
                      canCreateShipment
                        ? "“Create shipment” books it as prepaid, so the courier won't ask for the cash. If you book it in Delhivery's panel, choose prepaid there too."
                        : isDelhiveryWaybill(order.awbNumber)
                          ? "If Delhivery has it as Cash on Delivery, ask them to change it to prepaid, or the courier will ask for the cash again."
                          : ""
                    } ${undoProblem ?? ""}`
                : calledOff
                  ? refund.text
                  : cashDue && cashProblem
                    ? cashProblem
                    : !delivered
                      ? order.awbNumber === null || isDelhiveryWaybill(order.awbNumber)
                        ? "Confirms automatically once Delhivery reports this order delivered. If you set it to delivered yourself, you'll be asked about the cash. Press this only if the customer pays before that."
                        : "Set the order to delivered once it has arrived, and you'll be asked about the cash. Press this only if the customer pays before that."
                      : !cashDue
                        ? "The cash was collected. This order has been refunded since, in full or in part."
                        : `Delivered, but the cash isn't marked as collected. Press this once you have it.${isDelhiveryWaybill(order.awbNumber) ? " Delhivery's own delivered update also marks it." : ""}`}
            </p>
            {(confirmingCash === "paid" && canMarkCodCollected) ||
            (confirmingCash === "not paid" && canUndoCash) ? (
              <div className="mt-3 rounded-xl border border-cocoa/16 bg-cream px-4 py-4">
                <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
                  {cashDue ? "Has the customer already paid?" : "Mark it as not paid?"}
                </p>
                <p className="mt-1 text-xs leading-5 text-charcoal/60">
                  {cashDue
                    ? `Only say yes if you have the ${formatINR(order.total)}. The order is then marked as paid.`
                    : `Only if it was marked paid by mistake, or you've already sent the ${formatINR(order.total)} back to the customer. This doesn't send any money.${calledOff ? " You can't mark it as paid again after this." : ""}`}
                </p>
                {cashDue && isDelhiveryWaybill(order.awbNumber) ? (
                  <p className="mt-2 text-xs leading-5 text-burnt-red">
                    This parcel is already with Delhivery. If it was booked as
                    Cash on Delivery, ask Delhivery to change it to prepaid, or
                    the courier will ask the customer for the cash again. You
                    can&apos;t take this back while Delhivery has the parcel.
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={cashDue ? handleMarkCodCollected : handleUndoCash}
                    disabled={pending}
                    className="inline-flex items-center gap-2 whitespace-nowrap rounded-2xl bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.24em] text-cream shadow-[0_18px_40px_rgba(43,38,35,0.14)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-50"
                  >
                    {pending ? "Saving…" : cashDue ? "Yes, paid" : "Not paid"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmingCash(null)}
                    disabled={pending}
                    className="whitespace-nowrap text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55 hover:text-cocoa disabled:opacity-50"
                  >
                    Go back
                  </button>
                </div>
              </div>
            ) : canUndoCash ? (
              <button
                type="button"
                onClick={() => setConfirmingCash("not paid")}
                className="soft-link mt-2 text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55"
              >
                Not paid, or money sent back…
              </button>
            ) : null}
          </Card>
        ) : null}

        <Card>
          <SectionTitle>Invoice</SectionTitle>
          <a
            href={`/api/admin/orders/${order.id}/invoice.pdf`}
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-full border border-cocoa/22 bg-cream px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cocoa transition duration-500 hover:border-cocoa"
            target="_blank"
            rel="noreferrer"
          >
            <FileDown className="h-3.5 w-3.5" aria-hidden="true" />
            download tax invoice
          </a>
          <p className="mt-2 text-xs text-charcoal/50">
            Regenerates the GST invoice PDF from current order data.
          </p>

          {canResendConfirmation ? (
            <>
              <button
                type="button"
                onClick={handleResendConfirmation}
                disabled={pending}
                className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-full border border-cocoa/22 bg-cream px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cocoa transition duration-500 hover:border-cocoa disabled:opacity-50"
              >
                <Mail className="h-3.5 w-3.5" aria-hidden="true" />
                resend confirmation email
              </button>
              <p className="mt-2 text-xs text-charcoal/50">
                Re-sends the order confirmation with the invoice PDF
                attached — use this if a customer says they never got it.
              </p>
            </>
          ) : null}
        </Card>

        {order.creditNotes.length > 0 ? (
          <Card>
            <SectionTitle>Credit Notes</SectionTitle>
            <p className="mt-2 text-xs text-charcoal/50">
              Issued automatically whenever a refund is processed for this
              order — one per refund event, for GST filing.
            </p>
            <div className="mt-3 space-y-2">
              {order.creditNotes.map((cn) => (
                <div
                  key={cn.id}
                  className="rounded-xl border border-cocoa/18 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-charcoal">
                      {cn.creditNoteNumber}
                    </span>
                    <span className="text-sm text-charcoal/70">
                      {formatINR(cn.refundedAmount)}
                    </span>
                  </div>
                  {cn.needsReview ? (
                    <p className="mt-1 text-[11px] font-medium uppercase tracking-[0.14em] text-burnt-red">
                      Needs review — estimated GST split
                    </p>
                  ) : null}
                  <a
                    href={`/api/admin/credit-notes/${cn.id}/pdf`}
                    className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-cocoa transition duration-500 hover:text-maroon"
                    target="_blank"
                    rel="noreferrer"
                  >
                    <FileDown className="h-3 w-3" aria-hidden="true" />
                    download credit note
                  </a>
                </div>
              ))}
            </div>
          </Card>
        ) : null}

        {message?.area === "page" ? (
          <ActionMessage text={message.text} isError={message.isError} />
        ) : null}
      </aside>
    </div>
  );
}

// The result of an admin action: a quiet confirmation, or a red error. Same two
// looks this page has always used, now drawn in one place so the Shipment card
// and the bottom of the sidebar can't drift apart.
function ActionMessage({
  text,
  isError,
  className = "",
}: {
  text: string;
  isError: boolean;
  /** Spacing from the caller — put straight on the text, as the rest of the
   *  Shipment card does (no wrapper div). */
  className?: string;
}) {
  return isError ? (
    <p className={`${className} text-xs text-burnt-red`.trim()}>{text}</p>
  ) : (
    <p className={`${className} inline-flex items-center gap-2 text-xs text-cocoa`.trim()}>
      <RefreshCw className="h-3 w-3" aria-hidden="true" />
      {text}
    </p>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-cocoa/12 bg-cream p-5 shadow-[0_10px_28px_rgba(43,38,35,0.04)] md:p-6">
      {children}
    </section>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="font-display text-xl uppercase text-maroon">{children}</h2>
  );
}

function Row({
  label,
  value,
  strong,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="text-charcoal/60">{label}</span>
      <span
        className={`tabular-nums ${strong ? "font-display text-lg text-maroon" : "text-charcoal"}`}
      >
        {value}
      </span>
    </div>
  );
}
