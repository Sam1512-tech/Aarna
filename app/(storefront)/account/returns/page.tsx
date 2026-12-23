import type { Metadata } from "next";
import { AccountReturnsView } from "@/components/storefront/account-returns-view";
import { getMyReturns, getReturnableItems } from "@/lib/actions/account";
import { returnShippingFeeKept } from "@/lib/returns/shipping-fee";

export const metadata: Metadata = {
  title: "Returns & exchanges",
};

export default async function AccountReturnsPage() {
  const [returns, eligibleItems] = await Promise.all([
    getMyReturns().catch((err) => {
      console.error("[account returns] load failed:", err);
      return null;
    }),
    getReturnableItems().catch(() => []),
  ]);

  return (
    <AccountReturnsView
      loadFailed={returns === null}
      returns={(returns ?? []).map((r) => ({
        id: r.returnId,
        orderNumber: r.orderNumber,
        productTitle: r.productTitle,
        variantLabel: r.variantLabel,
        quantity: r.quantity,
        reason: r.reason,
        type: r.type,
        status: r.status,
        refundAmount: r.refundAmount,
        returnShippingFee: returnShippingFeeKept(r),
        qcOutcome: r.qcOutcome,
        rejectionReason: r.rejectionReason,
        adminNote: r.adminNote,
        createdAt: r.createdAt,
        outboundAwb: r.outboundAwb,
        reversePickupAwb: r.reversePickupAwb,
        paymentMethod: r.paymentMethod,
        refundUpiId: r.refundUpiId,
      }))}
      eligibleItems={eligibleItems}
    />
  );
}
