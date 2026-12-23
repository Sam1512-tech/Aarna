import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { CartCountSync } from "@/components/storefront/cart-count-sync";
import { OrderConfirmationView } from "@/components/storefront/order-confirmation-view";
import { getMyOrderDetail } from "@/lib/actions/account";
import { getCurrentCustomer } from "@/lib/actions/auth";
import { getCart } from "@/lib/actions/cart";
import { mayStillBePaid } from "@/lib/checkout/abandoned-checkouts";
import type { AddressInput } from "@/lib/types";

export const metadata: Metadata = {
  title: "Thank you for your order",
  robots: { index: false, follow: false },
};

export default async function OrderConfirmationPage({
  params,
}: {
  params: Promise<{ orderNumber: string }>;
}) {
  const { orderNumber } = await params;

  // Every order belongs to an account, so only its owner has anything to see.
  const customer = await getCurrentCustomer().catch(() => undefined);
  if (customer === null) {
    redirect(`/login?next=${encodeURIComponent(`/order-confirmation/${orderNumber}`)}`);
  }

  // `null` = this customer has no such order; `undefined` = couldn't be loaded
  // just now, which must not read as either "placed" or "not found".
  const order = await getMyOrderDetail(orderNumber).catch((err) => {
    console.error(`[order-confirmation] couldn't load ${orderNumber}:`, err);
    return undefined;
  });
  if (order === null) notFound();

  // Our own status can say "failed" while the money is on its way: the hold ran
  // out during a slow payment and the confirmation hasn't reached us yet. Ask
  // Razorpay before telling someone who has just paid that they haven't.
  let paymentStatus = order?.paymentStatus ?? null;
  if (paymentStatus === "failed") {
    if (order?.razorpayOrderId && (await mayStillBePaid(order.razorpayOrderId))) {
      paymentStatus = "pending";
    } else {
      redirect(`/payment-failed?order=${encodeURIComponent(orderNumber)}`);
    }
  }

  const shipping = (order?.shippingAddress as AddressInput | undefined) ?? null;

  // Re-sync the header badge with the real cart — the webhook clears the
  // purchased items a moment after payment, and the soft navigation here
  // would otherwise leave the badge showing the pre-purchase count.
  const cart = await getCart().catch(() => ({ itemCount: 0 }));

  return (
    <>
      <CartCountSync count={cart.itemCount} />
      <OrderConfirmationView
        orderNumber={orderNumber}
        shipping={shipping}
        hasDetail={Boolean(order)}
        paymentStatus={paymentStatus}
        paymentMethod={order?.paymentMethod ?? null}
        codFee={order?.codFee}
      />
    </>
  );
}
