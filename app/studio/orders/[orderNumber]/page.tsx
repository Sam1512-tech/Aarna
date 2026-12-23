import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AdminEmpty, AdminPageHeader } from "@/components/admin/admin-primitives";
import { getAdminOrderDetail } from "@/lib/actions/admin/orders";
import { OrderDetailView } from "./order-detail-view";

export const metadata: Metadata = { title: "Admin · order" };

export default async function AdminOrderDetailPage({
  params,
}: {
  params: Promise<{ orderNumber: string }>;
}) {
  const { orderNumber } = await params;
  // null is an order that doesn't exist; undefined is one that failed to load.
  const order = await getAdminOrderDetail(orderNumber).catch((err) => {
    console.error("[admin order] load failed:", err);
    return undefined;
  });
  if (order === null) notFound();
  if (!order) {
    return (
      <div>
        <AdminPageHeader eyebrow="Commerce · orders" title={`order ${orderNumber}`} />
        <div className="mt-6">
          <AdminEmpty
            title="Couldn't load this order"
            description="Something went wrong reading it. The order itself is not affected."
            cta={{ href: `/studio/orders/${encodeURIComponent(orderNumber)}`, label: "Try again" }}
          />
        </div>
      </div>
    );
  }

  return (
    <div>
      <AdminPageHeader
        eyebrow="Commerce · orders"
        title={`order ${order.orderNumber}`}
        intro={`placed ${new Date(order.createdAt).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" })} IST`}
      />
      <OrderDetailView order={order} />
    </div>
  );
}
