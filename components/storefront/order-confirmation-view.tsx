import Link from "next/link";
import { ArrowRight, Check, MapPin, ShieldCheck } from "lucide-react";
import { PaymentStatusRefresher } from "@/components/storefront/payment-status-refresher";
import type { AddressInput } from "@/lib/types";

interface OrderConfirmationViewProps {
  orderNumber: string;
  shipping: AddressInput | null;
  /** False when the order couldn't be loaded just now. */
  hasDetail: boolean;
  paymentStatus:
    | "pending"
    | "paid"
    | "failed"
    | "refunded"
    | "partially_refunded"
    | "cod_pending"
    | null;
  paymentMethod?: "prepaid" | "cod" | null;
  codFee?: number;
}

const SUPPORT_NOTE =
  "You'll receive your order confirmation, shipment tracking, and delivery updates via SMS and email once your order has been processed.";

export function OrderConfirmationView({
  orderNumber,
  shipping,
  hasDetail,
  paymentStatus,
  paymentMethod,
  codFee,
}: OrderConfirmationViewProps) {
  // cod_pending is a fully confirmed order (invoiced, stock reserved) — only
  // "pending" (a prepaid order whose payment.captured webhook hasn't landed
  // yet) is the real "still verifying" state.
  const stillVerifying = !hasDetail || paymentStatus === "pending";
  const isCod = paymentMethod === "cod";
  const paymentMethodLabel = isCod
    ? `Cash on Delivery${codFee && paymentStatus === "cod_pending" ? ` · pay ₹${(codFee / 100).toLocaleString("en-IN")} extra at delivery` : ""}`
    : "Razorpay · secure online payment";

  return (
    <section className="paper-grain min-h-screen bg-cream px-5 pb-24 pt-[128px] md:px-6 md:pt-36">
      {stillVerifying ? <PaymentStatusRefresher /> : null}
      <div className="mx-auto max-w-3xl">
        <header className="flex flex-col items-center text-center">
          <SuccessMark />
          <p className="mt-8 text-sm font-bold uppercase tracking-[0.24em] text-cocoa">
            {stillVerifying ? "Almost there" : "Thank you"}
          </p>
          <h1 className="mt-4 font-display text-[40px] leading-[1.05] text-maroon md:text-6xl">
            {stillVerifying
              ? "We're confirming your order"
              : "Your order is placed."}
          </h1>
          <p className="mt-5 max-w-md text-base leading-7 text-charcoal/65">
            {!hasDetail
              ? "We couldn't load your order just now. This page will keep trying."
              : stillVerifying
                ? "Your payment is still being verified. We'll automatically update your order status once confirmation is received."
                : SUPPORT_NOTE}
          </p>
        </header>

        <div className="mt-10 rounded-[28px] border border-cocoa/12 bg-cream/85 p-6 shadow-[0_18px_55px_rgba(43,38,35,0.06)] backdrop-blur-sm md:mt-12 md:p-9">
          <DetailRow label="Order id" value={orderNumber} mono />

          {shipping ? (
            <DetailRow
              label="Shipping to"
              icon={<MapPin className="h-4 w-4 text-cocoa" aria-hidden="true" />}
            >
              <p className="text-base leading-7 text-charcoal/80">
                {shipping.fullName}
                <br />
                {shipping.line1}
                {shipping.line2 ? (
                  <>
                    <br />
                    {shipping.line2}
                  </>
                ) : null}
                <br />
                {shipping.city}, {shipping.state} {shipping.pincode}
                <br />
                <span className="text-sm text-charcoal/55">
                  {shipping.phone}
                </span>
              </p>
            </DetailRow>
          ) : null}

          {hasDetail ? (
            <DetailRow
              label="Payment method"
              icon={<ShieldCheck className="h-4 w-4 text-cocoa" aria-hidden="true" />}
              value={paymentMethodLabel}
            />
          ) : null}
        </div>

        <div className="mt-10 grid gap-3 sm:grid-cols-2">
          <Link
            href="/shop"
            className="group/cta flex min-h-[56px] items-center justify-center rounded-2xl border border-cocoa/24 bg-cream px-6 shadow-[0_14px_34px_rgba(140,106,90,0.14)] transition duration-700 hover:bg-cocoa/12"
          >
            <span className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.24em] text-cocoa">
              Continue shopping
              <ArrowRight
                className="h-4 w-4 transition-transform duration-500 group-hover/cta:translate-x-1"
                aria-hidden="true"
              />
            </span>
          </Link>
          <Link
            href="/account/orders"
            className="group/cta flex min-h-[56px] items-center justify-center rounded-2xl bg-maroon px-6 shadow-[0_18px_40px_rgba(74,31,31,0.22)] transition duration-700 hover:bg-maroon/90 hover:shadow-[0_22px_52px_rgba(74,31,31,0.3)]"
          >
            <span className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.24em] text-cream">
              View orders
              <ArrowRight
                className="h-4 w-4 transition-transform duration-500 group-hover/cta:translate-x-1"
                aria-hidden="true"
              />
            </span>
          </Link>
        </div>
      </div>
    </section>
  );
}

function SuccessMark() {
  return (
    <div className="relative flex h-24 w-24 items-center justify-center">
      <span
        aria-hidden="true"
        className="absolute inset-0 rounded-full bg-cocoa/12"
      />
      <span
        aria-hidden="true"
        className="absolute inset-3 rounded-full bg-cocoa/15"
      />
      <span className="relative flex h-14 w-14 items-center justify-center rounded-full bg-maroon shadow-[0_18px_40px_rgba(74,31,31,0.22)]">
        <Check
          className="h-6 w-6 text-cream"
          aria-hidden="true"
          strokeWidth={2.4}
        />
      </span>
    </div>
  );
}

interface DetailRowProps {
  label: string;
  value?: string;
  icon?: React.ReactNode;
  mono?: boolean;
  children?: React.ReactNode;
}
function DetailRow({ label, value, icon, mono, children }: DetailRowProps) {
  return (
    <div className="border-b border-cocoa/10 py-5 first:pt-0 last:border-b-0 last:pb-0">
      <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
        {icon}
        <span>{label}</span>
      </div>
      {value ? (
        <p
          className={`mt-2 text-base text-charcoal/85 ${
            mono ? "font-medium tracking-wider tabular-nums" : ""
          }`}
        >
          {value}
        </p>
      ) : null}
      {children ? <div className="mt-2">{children}</div> : null}
    </div>
  );
}
