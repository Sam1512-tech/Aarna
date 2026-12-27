"use server";

import { and, desc, eq, gte, ilike, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { db, schema } from "@/lib/db";
import { requireAdmin } from "@/lib/actions/auth";
import { UnclearBookingError } from "@/lib/delhivery/unclear-booking";
import { generateInvoicePdf, generateInvoicePdfBatch } from "@/lib/invoice/generate";
import {
  buildInvoiceData,
  checkCouponPerCustomerOverage,
  incrementCouponUsage,
  releaseOrderHold,
  sendDeliveredMessage,
} from "@/lib/db/queries/orders";
import { getCreditNotesForOrder } from "@/lib/db/queries/credit-notes";
import { sendEmail } from "@/lib/resend";
import { applyStockMovement, getStockTakenByOrder } from "@/lib/db/queries/inventory";
import { ActionError } from "@/lib/action-error";
import { logAdminAction } from "@/lib/audit/log-admin-action";
import { alertAdminSuspiciousActivity } from "@/lib/security/alert-admin";
import { notifyIfFourthOrder } from "@/lib/loyalty/notify";
import { getCustomerPieceCounts, getFourthOrderIds } from "@/lib/db/queries/loyalty";
import {
  canTransitionFulfillment,
  type FulfillmentStatus,
} from "@/lib/orders/fulfillment-transitions";
import { isCalledOff } from "@/lib/orders/called-off";
import { codCounts, whyCashCantBeMarked, whyCashCantBeUndone } from "@/lib/orders/cod-cash";
import {
  AWB_MAX_LENGTH,
  isCourierName,
  isDelhiveryWaybill,
  manualShipmentProblem,
  manualShipmentReference,
  SHIPMENT_CLAIM_MINUTES,
  shipmentLabel,
  SHIPPABLE_STATUSES,
  whyNoNewShipment,
  whyNotAttachable,
} from "@/lib/orders/shipping-rules";

const { orders, orderItems, productImages, productVariants, orderRefundEvents } = schema;

type PaymentStatus =
  | "pending"
  | "paid"
  | "failed"
  | "refunded"
  | "partially_refunded"
  | "cod_pending";

function assertValidTransition(from: FulfillmentStatus, to: FulfillmentStatus) {
  if (!canTransitionFulfillment(from, to)) {
    throw new ActionError(`Cannot move order from "${from}" to "${to}"`);
  }
}

// ── List ─────────────────────────────────────────────────────────────────────

export interface AdminOrderFilters {
  fulfillmentStatus?: FulfillmentStatus;
  paymentStatus?: PaymentStatus;
  search?: string; // matches orderNumber, email, or phone
  from?: Date;
  to?: Date;
  page?: number;
  pageSize?: number;
}

export interface AdminOrderListItem {
  id: string;
  orderNumber: string;
  email: string;
  phone: string;
  subtotal: number;
  discount: number;
  shippingFee: number;
  total: number;
  paymentMethod: "prepaid" | "cod";
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentStatus;
  invoiceNumber: string | null;
  awbNumber: string | null;
  placedAt: Date | null;
  createdAt: Date;
  itemCount: number;
  /** This order is its customer's 4th counted order (see lib/loyalty). */
  fourthOrder: boolean;
  /**
   * Pieces this order's customer has ordered in total, over their counted
   * orders (see lib/loyalty/pieces.ts) — null when the order has no customer
   * or the lookup failed (the list then just shows no number).
   */
  customerPieces: number | null;
}

export interface AdminOrderListResult {
  items: AdminOrderListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export async function getAdminOrders(
  filters: AdminOrderFilters = {},
): Promise<AdminOrderListResult> {
  await requireAdmin();

  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.max(1, Math.min(100, filters.pageSize ?? 25));
  const offset = (page - 1) * pageSize;

  const conditions = [];
  if (filters.fulfillmentStatus) {
    conditions.push(eq(orders.fulfillmentStatus, filters.fulfillmentStatus));
  }
  if (filters.paymentStatus) {
    conditions.push(eq(orders.paymentStatus, filters.paymentStatus));
  }
  if (filters.from) conditions.push(gte(orders.createdAt, filters.from));
  if (filters.to) conditions.push(lte(orders.createdAt, filters.to));
  if (filters.search?.trim()) {
    const q = `%${filters.search.trim()}%`;
    conditions.push(
      or(
        ilike(orders.orderNumber, q),
        ilike(orders.email, q),
        ilike(orders.phone, q),
      )!,
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [orderRows, totalRows] = await Promise.all([
    db
      .select()
      .from(orders)
      .where(whereClause)
      .orderBy(desc(orders.createdAt))
      .limit(pageSize)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(whereClause),
  ]);

  if (orderRows.length === 0) {
    return { items: [], total: totalRows[0]?.count ?? 0, page, pageSize };
  }

  // Batch the item-count subquery
  const orderIds = orderRows.map((o) => o.id);
  const customerIds = orderRows.flatMap((o) => (o.customerId ? [o.customerId] : []));
  const [itemCounts, fourthOrderIds, pieceCounts] = await Promise.all([
    db
      .select({
        orderId: orderItems.orderId,
        count: sql<number>`sum(${orderItems.quantity})::int`,
      })
      .from(orderItems)
      .where(inArray(orderItems.orderId, orderIds))
      .groupBy(orderItems.orderId),
    // A badge is a nice-to-have on a list that must always load — if this
    // lookup fails, log it and show the list without badges (the Customers
    // page and the alert email are the reliable paths).
    getFourthOrderIds(orderIds).catch((err) => {
      console.error("[admin orders] 4th-order badge lookup failed:", err);
      return new Set<string>();
    }),
    // Same reasoning: the list must always load, so a failed lookup shows
    // no pieces number (null) rather than failing the page or showing a
    // wrong 0.
    getCustomerPieceCounts(customerIds).catch((err) => {
      console.error("[admin orders] customer pieces lookup failed:", err);
      return null;
    }),
  ]);
  const countByOrder = new Map(itemCounts.map((r) => [r.orderId, r.count]));

  const items: AdminOrderListItem[] = orderRows.map((o) => ({
    id: o.id,
    orderNumber: o.orderNumber,
    email: o.email,
    phone: o.phone,
    subtotal: o.subtotal,
    discount: o.discount,
    shippingFee: o.shippingFee,
    total: o.total,
    paymentMethod: o.paymentMethod,
    paymentStatus: o.paymentStatus,
    fulfillmentStatus: o.fulfillmentStatus,
    invoiceNumber: o.invoiceNumber,
    awbNumber: o.awbNumber,
    placedAt: o.placedAt,
    createdAt: o.createdAt,
    itemCount: countByOrder.get(o.id) ?? 0,
    fourthOrder: fourthOrderIds.has(o.id),
    customerPieces:
      o.customerId && pieceCounts ? (pieceCounts.get(o.customerId) ?? 0) : null,
  }));

  return { items, total: totalRows[0]?.count ?? 0, page, pageSize };
}

// ── Detail ───────────────────────────────────────────────────────────────────

export async function getAdminOrderDetail(idOrOrderNumber: string) {
  await requireAdmin();

  // Try lookup by id first, fall back to order number
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      idOrOrderNumber,
    );

  const order = await db
    .select()
    .from(orders)
    .where(
      isUuid
        ? eq(orders.id, idOrOrderNumber)
        : eq(orders.orderNumber, idOrOrderNumber),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!order) return null;

  // Items + first image per product (for visual order summary in admin)
  const items = await db
    .select({
      id: orderItems.id,
      variantId: orderItems.variantId,
      productTitleSnapshot: orderItems.productTitleSnapshot,
      variantLabelSnapshot: orderItems.variantLabelSnapshot,
      skuSnapshot: orderItems.skuSnapshot,
      unitPriceSnapshot: orderItems.unitPriceSnapshot,
      quantity: orderItems.quantity,
      lineTotal: orderItems.lineTotal,
      productId: productVariants.productId,
    })
    .from(orderItems)
    .leftJoin(productVariants, eq(productVariants.id, orderItems.variantId))
    .where(eq(orderItems.orderId, order.id));

  const productIds = items
    .map((i) => i.productId)
    .filter((id): id is string => id !== null);

  const imageRows =
    productIds.length > 0
      ? await db
          .select({
            productId: productImages.productId,
            url: productImages.url,
            sortOrder: productImages.sortOrder,
          })
          .from(productImages)
          .where(inArray(productImages.productId, productIds))
      : [];

  const imageByProduct = new Map<string, string>();
  for (const img of imageRows.sort((a, b) => a.sortOrder - b.sortOrder)) {
    if (!imageByProduct.has(img.productId))
      imageByProduct.set(img.productId, img.url);
  }

  const hydratedItems = items.map((i) => ({
    id: i.id,
    variantId: i.variantId,
    productTitle: i.productTitleSnapshot,
    variantLabel: i.variantLabelSnapshot,
    sku: i.skuSnapshot,
    unitPrice: i.unitPriceSnapshot,
    quantity: i.quantity,
    lineTotal: i.lineTotal,
    imageUrl: i.productId ? imageByProduct.get(i.productId) ?? null : null,
  }));

  const creditNoteRows = await getCreditNotesForOrder(order.id);
  const creditNotes = creditNoteRows.map((c) => ({
    id: c.id,
    creditNoteNumber: c.creditNoteNumber,
    refundedAmount: c.refundedAmount,
    createdAt: c.createdAt.toISOString(),
    needsReview: c.needsReview,
  }));

  const isFourthOrder = await getFourthOrderIds([order.id])
    .then((ids) => ids.has(order.id))
    .catch((err) => {
      console.error("[admin order] 4th-order lookup failed:", err);
      return false;
    });

  return { ...order, items: hydratedItems, creditNotes, isFourthOrder };
}

// ── Status updates ───────────────────────────────────────────────────────────

/**
 * `cashCollected` is the admin's yes to "Was the cash collected?", asked when a
 * COD order is set to delivered by hand (Delhivery's own delivered update
 * confirms the cash itself). It's saved together with the status, so the order
 * can't end up delivered with the answer lost.
 */
export async function updateOrderFulfillmentStatus(
  orderId: string,
  newStatus: FulfillmentStatus,
  options?: { cashCollected?: boolean },
) {
  const admin = await requireAdmin();

  const { updated, changed, cashMarked } = await db.transaction(async (tx) => {
    // Locked, so a double click, a second admin or a courier update waits here
    // and then sees what this one did, instead of both acting on the old status.
    const [order] = await tx
      .select({
        orderNumber: orders.orderNumber,
        fulfillmentStatus: orders.fulfillmentStatus,
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
      })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1)
      .for("update");
    if (!order) throw new ActionError("Order not found");

    assertValidTransition(order.fulfillmentStatus, newStatus);
    const changed = order.fulfillmentStatus !== newStatus;

    // Only cash that is still due: if Delhivery's update or another admin got
    // here first, the order is already paid and must not be counted again.
    const cashMarked =
      options?.cashCollected === true &&
      newStatus === "delivered" &&
      order.paymentMethod === "cod" &&
      order.paymentStatus === "cod_pending";

    // Cancelling puts the pieces back on sale, in this same transaction so the
    // order can't end up cancelled with its stock lost. An unpaid order gives up
    // its hold (payment "failed"), so if the customer still pays, markOrderPaid
    // knows to take the pieces again; nothing is left to give back after that.
    if (changed && newStatus === "cancelled") {
      await releaseOrderHold(orderId, tx);
      const taken = await getStockTakenByOrder(order.orderNumber, tx);
      await applyStockMovement(taken, 1, "return", order.orderNumber, tx);
    }

    const [updated] = await tx
      .update(orders)
      .set({
        fulfillmentStatus: newStatus,
        updatedAt: new Date(),
        // coalesce: setting "delivered" again must not move the delivery date.
        ...(newStatus === "delivered"
          ? { deliveredAt: sql`coalesce(${orders.deliveredAt}, now())` }
          : {}),
        ...(cashMarked ? { paymentStatus: "paid" as const } : {}),
      })
      .where(eq(orders.id, orderId))
      .returning();
    return { updated, changed, cashMarked };
  });

  // Nobody else tells the customer about a parcel Delhivery isn't carrying.
  // First, so nothing below can keep it from going out.
  if (changed && newStatus === "delivered" && !isDelhiveryWaybill(updated.awbNumber)) {
    after(() => sendDeliveredMessage(updated));
  }

  revalidatePath("/studio/orders");
  revalidatePath(`/studio/orders/${updated.orderNumber}`);
  revalidatePath("/account/orders"); // customer-facing order list

  if (changed) {
    await logAdminAction(admin.id, "order.fulfillment_status_update", "order", orderId, {
      newStatus,
    });
  }
  if (cashMarked) {
    await logAdminAction(admin.id, "order.mark_cod_collected", "order", orderId, {
      orderNumber: updated.orderNumber,
    });
  }
  // Paid just now, or before it was delivered. Otherwise it's counted when the
  // cash comes in.
  if ((changed || cashMarked) && codCounts(updated)) await countCollectedOrder(updated);

  return updated;
}

/**
 * Attach a courier AWB number: after booking the shipment outside the app, or to
 * recover an order left at "PENDING" (see createDelhiveryShipment). Attaching to
 * an order that hasn't shipped yet marks it shipped, same as creating one does.
 *
 * An AWB that is already there is only overwritten with `{ replace: true }`, the
 * separately confirmed "Replace shipment" on the order page. Overwriting used to
 * be silent, and once left an order with two waybills run together in one value
 * (AARNA-001034, a barcode scanned twice).
 */
export async function attachAwbNumber(
  orderId: string,
  awbNumber: string,
  options?: { replace?: boolean },
) {
  const admin = await requireAdmin();

  const typed = awbNumber.trim();
  if (!typed) throw new ActionError("AWB number is required");
  const byHand = isCourierName(typed);
  const awb = byHand ? manualShipmentReference(typed) : typed;
  if (awb.length > AWB_MAX_LENGTH) {
    throw new ActionError(
      `That's ${typed.length} characters, too long for an AWB number. Check it wasn't pasted or scanned twice.`,
    );
  }

  const { updated, replacedAwb } = await db.transaction(async (tx) => {
    // Courier updates find their order by AWB, so one AWB must never sit on two
    // orders. There is no unique index on the column: this makes two admins
    // attaching the same number take turns, so the second one sees the first.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`awb:${awb}`}))`);

    const [order] = await tx
      .select({
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
        fulfillmentStatus: orders.fulfillmentStatus,
        awbNumber: orders.awbNumber,
      })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1)
      .for("update");
    if (!order) throw new ActionError("Order not found");

    const problem = whyNotAttachable(order);
    if (problem) throw new ActionError(`${problem}, so an AWB can't be attached`);

    const replacedAwb = order.awbNumber === "PENDING" ? null : order.awbNumber;
    if (replacedAwb && !options?.replace) {
      throw new ActionError(
        `${shipmentLabel(replacedAwb)}. Use "Replace shipment" if that is wrong.`,
      );
    }

    const [other] = byHand
      ? []
      : await tx
          .select({ orderNumber: orders.orderNumber })
          .from(orders)
          .where(and(eq(orders.awbNumber, awb), ne(orders.id, orderId)))
          .limit(1);
    if (other) {
      throw new ActionError(`AWB ${awb} is already on order ${other.orderNumber}. Check the number.`);
    }

    const [updated] = await tx
      .update(orders)
      .set({
        awbNumber: awb,
        ...(SHIPPABLE_STATUSES.includes(order.fulfillmentStatus) && {
          fulfillmentStatus: "shipped" as const,
        }),
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId))
      .returning();
    return { updated, replacedAwb };
  });

  revalidatePath("/studio/orders");
  revalidatePath(`/studio/orders/${updated.orderNumber}`);
  revalidatePath("/account/orders");

  await logAdminAction(admin.id, "order.attach_awb", "order", orderId, {
    awbNumber: awb,
    ...(replacedAwb && { replacedAwb }),
  });

  return updated;
}

// ── Shipment creation (Delhivery) ────────────────────────────────────────────

const FALLBACK_ITEM_WEIGHT_GRAMS = 450; // typical garment when variant has no weight

/**
 * Creates the Delhivery forward shipment for a paid order and attaches the
 * AWB. This is the "Create shipment" button on the admin order detail page.
 *
 * Flow: allocate waybill → manifest shipment with the order's shipping
 * address → save AWB on the order (auto-advances processing → shipped).
 * Delhivery then owns pickup + all customer shipping notifications.
 *
 * Every successful call books a real parcel (Delhivery doesn't notice a repeated
 * order number), so the order is claimed with "PENDING" first, and once
 * Delhivery has confirmed, the claim is never given back.
 */
export async function createDelhiveryShipment(orderId: string) {
  const admin = await requireAdmin();

  const order = await db
    .select()
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!order) throw new ActionError("Order not found");
  const problem = whyNoNewShipment(order);
  if (problem) throw new ActionError(problem);

  // Atomically claim the order BEFORE calling Delhivery's real
  // waybill+manifest API. The order.awbNumber check above is just a
  // fast-path/friendly-error check — on its own it doesn't stop two
  // near-simultaneous clicks (double-click, two admin tabs) from both
  // passing it and both calling Delhivery, booking two physical pickups for
  // one order. This conditional UPDATE is the actual lock: only the request
  // whose WHERE clause still matches (awb_number still NULL, not cancelled or
  // refunded meanwhile) claims the order with a "PENDING" sentinel; the loser gets
  // zero rows back and aborts before ever touching Delhivery.
  const claimed = await db
    .update(orders)
    .set({ awbNumber: "PENDING", updatedAt: new Date() })
    .where(
      and(
        eq(orders.id, orderId),
        isNull(orders.awbNumber),
        eq(orders.paymentStatus, order.paymentStatus),
        inArray(orders.fulfillmentStatus, [...SHIPPABLE_STATUSES]),
      ),
    )
    .returning({ id: orders.id });

  if (claimed.length === 0) {
    throw new ActionError(
      "This order changed, or a shipment is already being created for it — refresh the page to see",
    );
  }

  const shipping = order.shippingAddress as {
    fullName: string;
    phone: string;
    line1: string;
    line2?: string;
    city: string;
    state: string;
    pincode: string;
  };

  const collectCash = order.paymentMethod === "cod" && order.paymentStatus === "cod_pending";

  let waybill: string;
  try {
    // Total parcel weight = sum of variant weights × quantities (fallback per item)
    const items = await db
      .select({
        quantity: orderItems.quantity,
        weightGrams: productVariants.weightGrams,
      })
      .from(orderItems)
      .leftJoin(productVariants, eq(productVariants.id, orderItems.variantId))
      .where(eq(orderItems.orderId, order.id));

    const weightGrams = items.reduce(
      (sum, i) => sum + (i.weightGrams ?? FALLBACK_ITEM_WEIGHT_GRAMS) * i.quantity,
      0,
    );

    const { fetchWaybill, createShipment } = await import("@/lib/delhivery");

    const requestedWaybill = await fetchWaybill();

    // createShipment validates Delhivery's response and throws if the
    // shipment was actually rejected (see lib/delhivery/index.ts) — the
    // returned waybill is what Delhivery confirmed, which should match
    // requestedWaybill but is trusted over it as the source of truth for
    // what was really created.
    ({ waybill } = await createShipment({
      orderNumber: order.orderNumber,
      waybill: requestedWaybill,
      name: shipping.fullName,
      address: [shipping.line1, shipping.line2].filter(Boolean).join(", "),
      pincode: shipping.pincode,
      city: shipping.city,
      state: shipping.state,
      phone: shipping.phone,
      totalAmount: Math.round(order.total / 100), // Delhivery expects rupees
      weightGrams: Math.max(weightGrams, 100),
      // A COD order the customer has already paid must not be collected again.
      // The payment status can't change under this: the claim above only wins
      // while it's still the one read, and a claimed order refuses a change.
      paymentMode: collectCash ? "COD" : "Prepaid",
      // order.total already includes codFee (see initCheckout) — the full
      // amount Delhivery's courier collects at the door, not just the
      // merchandise value.
      codAmount: collectCash ? Math.round(order.total / 100) : undefined,
    }));
  } catch (err) {
    // It may be booked: keep the claim, so nobody books a second parcel without
    // looking in Delhivery's panel first (then attachAwbNumber or
    // clearShipmentClaim). Emailed too: what's on screen is gone on a reload.
    if (err instanceof UnclearBookingError) {
      await alertAdminSuspiciousActivity({
        event: "A Delhivery parcel may or may not be booked",
        detail: `${err.message} Do that on /studio/orders/${order.orderNumber}: attach the AWB there, or press "It isn't in Delhivery's panel".`,
      }).catch((alertErr) => {
        console.error("[admin] unclear-booking alert failed:", alertErr);
      });
      throw err;
    }
    // Nothing was booked: give the claim back so a retry can work.
    await db
      .update(orders)
      .set({ awbNumber: null, updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.awbNumber, "PENDING")))
      .catch((rollbackErr) => {
        // The order now stays at "PENDING" and "Create shipment" stays off, so
        // somebody has to be told that "Attach AWB" is the way out.
        console.error(
          `[admin] failed to roll back PENDING awb claim for order ${orderId} after shipment creation failure:`,
          rollbackErr,
        );
        alertAdminSuspiciousActivity({
          event: "Order stuck with a PENDING shipment claim after a failed rollback",
          detail: `Order ${order.orderNumber}: shipment creation failed and the follow-up cleanup (clearing the temporary "PENDING" AWB claim) also failed, so the order is now stuck showing a shipment claim it doesn't really have — "Create shipment" won't reappear for it. Use the "Attach AWB" field on /studio/orders/${order.orderNumber} to recover (or retry after the underlying issue clears).`,
        }).catch((alertErr) => {
          console.error("[admin] rollback-failure alert itself failed:", alertErr);
        });
      });
    throw err;
  }

  // From here on the parcel is really booked. If its AWB can't be saved, the
  // claim stays at "PENDING" (nothing below clears it), so another click can't
  // book a second one, and the admin gets the AWB to attach by hand.
  //
  // Still conditional: the order may have been cancelled, or given another AWB,
  // while Delhivery was answering, and that must not be overwritten.
  const [updated] = await db
    .update(orders)
    .set({
      awbNumber: waybill,
      fulfillmentStatus: "shipped",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(orders.id, orderId),
        eq(orders.awbNumber, "PENDING"),
        inArray(orders.fulfillmentStatus, [...SHIPPABLE_STATUSES]),
      ),
    )
    .returning()
    .catch(async (err) => {
      console.error(
        `[admin] createDelhiveryShipment: AWB ${waybill} is booked for ${order.orderNumber} but couldn't be saved:`,
        err,
      );
      await alertAdminSuspiciousActivity({
        event: "Delhivery shipment booked but its AWB wasn't saved",
        detail: `Order ${order.orderNumber}: Delhivery booked AWB ${waybill}, but saving it on the order failed. Don't create the shipment again. Open /studio/orders/${order.orderNumber}, paste ${waybill} into "AWB number" and press Attach.`,
      });
      throw new ActionError(
        `Delhivery booked this shipment (AWB ${waybill}), but it couldn't be saved here. Don't create it again: paste ${waybill} into "AWB number" and press Attach.`,
      );
    });

  if (!updated) {
    console.error(
      `[admin] createDelhiveryShipment: AWB ${waybill} is booked for ${order.orderNumber}, but the order changed meanwhile, so it was NOT recorded.`,
    );
    await alertAdminSuspiciousActivity({
      event: "Delhivery shipment booked for an order that changed state mid-request",
      detail: `Order ${order.orderNumber}: Delhivery booked AWB ${waybill}, but the order was changed (most likely cancelled) while that was in progress, so the AWB was not saved on it. The shipment is real. If the order was cancelled, cancel AWB ${waybill} in Delhivery's panel too; if it wasn't, check which AWB /studio/orders/${order.orderNumber} should have.`,
    });
    throw new ActionError(
      `Delhivery booked this shipment (AWB ${waybill}), but the order was changed while that was in progress (it may have just been cancelled), so the AWB was not saved. If it was cancelled, cancel AWB ${waybill} in Delhivery's panel too.`,
    );
  }

  revalidatePath("/studio/orders");
  revalidatePath(`/studio/orders/${order.orderNumber}`);
  revalidatePath("/account/orders");

  await logAdminAction(admin.id, "order.create_shipment", "order", orderId, {
    awbNumber: updated.awbNumber,
  });

  return updated;
}

/**
 * Gives an order left at "PENDING" back to "Create shipment", once the admin has
 * looked in Delhivery's panel and the parcel isn't there. If it is there,
 * attachAwbNumber is the way on instead.
 */
export async function clearShipmentClaim(orderId: string) {
  const admin = await requireAdmin();

  const startedBefore = new Date(Date.now() - SHIPMENT_CLAIM_MINUTES * 60 * 1000);
  const [updated] = await db
    .update(orders)
    .set({ awbNumber: null, updatedAt: new Date() })
    .where(
      and(
        eq(orders.id, orderId),
        eq(orders.awbNumber, "PENDING"),
        lt(orders.updatedAt, startedBefore),
      ),
    )
    .returning();
  if (!updated) {
    throw new ActionError(
      `This shipment was started less than ${SHIPMENT_CLAIM_MINUTES} minutes ago, or the order has changed since. Wait a moment, then look at the order again.`,
    );
  }

  revalidatePath("/studio/orders");
  revalidatePath(`/studio/orders/${updated.orderNumber}`);
  await logAdminAction(admin.id, "order.clear_shipment_claim", "order", orderId);

  return updated;
}

/**
 * Records an order as shipped by some means outside Delhivery — e.g. an
 * in-city order handed to Porter or another local courier, or delivered in
 * person. Same eligibility as createDelhiveryShipment (a paid, unshipped
 * order), just without ever calling Delhivery: nothing here should differ from
 * a real Delhivery-booked shipment except which carrier actually delivered it
 * and that awbNumber holds a "MANUAL:" reference instead of a real waybill
 * (lib/returns/manual-shipment.ts). No stock movement here — unlike an
 * exchange's replacement, a forward order's stock was already decremented at
 * checkout (initCheckout), not at shipment time.
 */
export async function markOrderShippedManually(
  orderId: string,
  input: { carrier: string; trackingReference?: string },
) {
  const admin = await requireAdmin();

  const inputProblem = manualShipmentProblem(input.carrier, input.trackingReference);
  if (inputProblem) throw new ActionError(inputProblem);
  const reference = manualShipmentReference(input.carrier, input.trackingReference);

  const updated = await db.transaction(async (tx) => {
    // Locked, so nothing can cancel or ship this order between the checks and
    // the write.
    const [order] = await tx
      .select({
        paymentStatus: orders.paymentStatus,
        paymentMethod: orders.paymentMethod,
        fulfillmentStatus: orders.fulfillmentStatus,
        awbNumber: orders.awbNumber,
      })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1)
      .for("update");
    if (!order) throw new ActionError("Order not found");

    const problem = whyNoNewShipment(order);
    if (problem) throw new ActionError(problem);

    const [updated] = await tx
      .update(orders)
      .set({ awbNumber: reference, fulfillmentStatus: "shipped", updatedAt: new Date() })
      .where(eq(orders.id, orderId))
      .returning();
    return updated;
  });

  revalidatePath("/studio/orders");
  revalidatePath(`/studio/orders/${updated.orderNumber}`);
  revalidatePath("/account/orders");

  await logAdminAction(admin.id, "order.ship_manually", "order", orderId, {
    reference,
  });

  return updated;
}

/**
 * What follows once a COD order is both paid and delivered (codCounts), whichever
 * came last. Call it after that is committed, and only from the call that made it
 * so, or the order is counted twice. Never throws.
 */
async function countCollectedOrder(order: {
  id: string;
  orderNumber: string;
  couponCode: string | null;
  customerId: string | null;
}) {
  // The order starts to count towards the customer's 4th order right here, the
  // same one-time moment applyDelhiveryStatus fires it at. Email only, never throws.
  await notifyIfFourthOrder(order.id);

  // Same "spend a coupon's usage only once revenue is real" point the
  // automatic path fires from — see applyDelhiveryStatus's own comment.
  if (order.couponCode) {
    try {
      const counted = await incrementCouponUsage(order.couponCode);
      if (!counted) {
        await alertAdminSuspiciousActivity({
          event: "Coupon redeemed past its usage limit",
          detail: `Order ${order.orderNumber} (COD) had its cash collection manually confirmed with coupon "${order.couponCode}", but the coupon's usage limit was already reached — the discount was still honored, just not counted toward the limit. Check /studio/coupons.`,
        }).catch(() => {});
      }
    } catch (err) {
      console.error("[admin] cash collected: coupon usage increment failed:", err);
    }
    if (order.customerId) {
      try {
        const overage = await checkCouponPerCustomerOverage(order.customerId, order.couponCode);
        if (overage?.overLimit) {
          await alertAdminSuspiciousActivity({
            event: "Coupon redeemed past its per-customer limit",
            detail: `Order ${order.orderNumber} (COD) confirmed with coupon "${order.couponCode}" — this customer has now redeemed it ${overage.timesUsed} time(s), over their per-customer limit of ${overage.limit}. Check /studio/coupons and /studio/orders.`,
          }).catch(() => {});
        }
      } catch (err) {
        console.error("[admin] cash collected: per-customer overage check failed:", err);
      }
    }
  }
}

/**
 * Marks a COD order's cash as collected. Delhivery's delivered update does this
 * by itself (applyDelhiveryStatus), so this is for the rest: a customer who paid
 * before the parcel arrived, an order set to delivered by hand before the cash
 * was in, or a courier's mis-scan.
 *
 * Before delivery it only changes the payment status: createDelhiveryShipment
 * then books the parcel as prepaid, and the order is counted when it's delivered.
 *
 * Returns the AWB as it is now: a page opened before the parcel was booked has to
 * warn that the courier may still collect the cash.
 */
export async function markCodCollected(orderId: string): Promise<{ awbNumber: string | null }> {
  const admin = await requireAdmin();
  const order = await setCodPayment(orderId, "paid", whyCashCantBeMarked);

  if (codCounts(order)) await countCollectedOrder(order);

  await logAdminAction(admin.id, "order.mark_cod_collected", "order", orderId, {
    orderNumber: order.orderNumber,
    ...(order.fulfillmentStatus !== "delivered" && { beforeDelivery: true }),
  });
  return { awbNumber: order.awbNumber };
}

/**
 * Takes "paid" back from a COD order that hasn't been delivered: it was a wrong
 * click, or the money was sent back to the customer. Moves no money. Nothing has
 * to be uncounted, because an order is only counted once it's delivered.
 */
export async function undoCodCollected(orderId: string): Promise<{ ok: true }> {
  const admin = await requireAdmin();
  const order = await setCodPayment(orderId, "cod_pending", whyCashCantBeUndone);

  await logAdminAction(admin.id, "order.undo_cod_collected", "order", orderId, {
    orderNumber: order.orderNumber,
  });
  return { ok: true };
}

/** Returns the order as it is after the change. */
async function setCodPayment(
  orderId: string,
  paymentStatus: "paid" | "cod_pending",
  whyNot: typeof whyCashCantBeMarked,
) {
  const updated = await db.transaction(async (tx) => {
    // Locked, so a second click, a delivered update or a booking that starts at
    // the same moment waits here, or is seen here, and nothing is counted twice.
    const [order] = await tx
      .select({
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
        fulfillmentStatus: orders.fulfillmentStatus,
        awbNumber: orders.awbNumber,
      })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1)
      .for("update");
    if (!order) throw new ActionError("Order not found");
    const problem = whyNot(order);
    if (problem) throw new ActionError(problem);

    const [updated] = await tx
      .update(orders)
      .set({ paymentStatus, updatedAt: new Date() })
      .where(eq(orders.id, orderId))
      .returning();
    return updated;
  });

  revalidatePath("/studio/orders");
  revalidatePath(`/studio/orders/${updated.orderNumber}`);
  revalidatePath("/account/orders"); // the customer sees the payment status there
  return updated;
}

// ── Invoice ──────────────────────────────────────────────────────────────────

/**
 * Re-generates the invoice PDF for an existing order. Returns the buffer for
 * download or email re-send. The order must already have an invoice number
 * (set by the Razorpay webhook on payment.captured).
 */
export async function regenerateInvoicePdf(orderId: string): Promise<Buffer> {
  await requireAdmin();

  const order = await db
    .select()
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!order) throw new ActionError("Order not found");
  if (!order.invoiceNumber) {
    throw new ActionError(
      "Order has no invoice number — invoice is generated when payment is captured.",
    );
  }

  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id));

  const invoiceData = buildInvoiceData(
    { ...order, orderItems: items },
    order.invoiceNumber,
  );
  return generateInvoicePdf(invoiceData);
}

/**
 * Manually re-sends the order-confirmation email (with invoice PDF
 * attached) for an already-paid order. The `payment.captured` webhook sends
 * this automatically, but that step is deliberately best-effort — a
 * transient failure there (a Resend outage, a PDF-rendering hiccup) never
 * blocks the payment itself, which means it can also leave a real customer
 * never having received their confirmation with no automatic retry. This is
 * the recovery path an admin uses once alerted to that (see the webhook's
 * own alertAdminSuspiciousActivity call), rather than the customer having to
 * notice and ask.
 */
export async function resendOrderConfirmationEmail(orderId: string): Promise<{ ok: true }> {
  const admin = await requireAdmin();

  const order = await db
    .select()
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!order) throw new ActionError("Order not found");
  // A COD order is fully invoiced at cod_pending (see initCheckout) — no
  // payment.captured webhook to wait behind — so it belongs in this
  // eligible set alongside prepaid's paid/partially_refunded, not excluded
  // from it. Real gap this closes: initCheckout's own COD invoice-email
  // failure alert points admins at this exact action as the recovery path.
  const eligible =
    order.paymentStatus === "paid" ||
    order.paymentStatus === "partially_refunded" ||
    (order.paymentMethod === "cod" && order.paymentStatus === "cod_pending");
  if (!eligible) {
    throw new ActionError("Order hasn't been paid — nothing to send a confirmation for");
  }
  if (isCalledOff(order.fulfillmentStatus)) {
    throw new ActionError(
      `Order is ${order.fulfillmentStatus}, so its confirmation can't be sent again`,
    );
  }
  if (!order.invoiceNumber) {
    throw new ActionError(
      "Order has no invoice number — invoice is generated when payment is captured.",
    );
  }

  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id));

  const orderWithItems = { ...order, orderItems: items };
  const invoiceData = buildInvoiceData(orderWithItems, order.invoiceNumber);
  const pdfBuffer = await generateInvoicePdf(invoiceData);
  const pdfFilename = `${order.invoiceNumber.replace(/\//g, "-")}.pdf`;

  await sendEmail({
    to: order.email,
    subject: `Order Confirmed — ${order.orderNumber} | Aarna`,
    templateKey: "order_receipt",
    data: { order: orderWithItems, invoiceNumber: order.invoiceNumber },
    attachments: [{ filename: pdfFilename, content: pdfBuffer }],
  });

  await logAdminAction(admin.id, "order.resend_confirmation_email", "order", orderId, {
    email: order.email,
  });

  return { ok: true };
}

const MAX_BATCH_INVOICES = 200;

/**
 * Re-generates invoice PDFs for several orders at once, merged into a single
 * PDF (one page per invoice) — powers the "print selected invoices" action on
 * the admin orders list, so printing a batch is one file, not N downloads.
 * Orders without an invoice number (never paid) are silently skipped, same
 * as a single missing variant is skipped in generateHangTagsForVariants.
 */
export async function regenerateInvoicePdfBatch(selectedIds: string[]): Promise<Buffer> {
  const admin = await requireAdmin();

  // One page per order, even if an id was sent twice.
  const orderIds = [...new Set(selectedIds)];
  if (orderIds.length === 0) throw new ActionError("Pick at least one order");
  if (orderIds.length > MAX_BATCH_INVOICES) {
    throw new ActionError(`Pick ${MAX_BATCH_INVOICES} orders or fewer at a time`);
  }

  const [orderRows, itemRows] = await Promise.all([
    db.select().from(orders).where(inArray(orders.id, orderIds)),
    db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds)),
  ]);

  const orderById = new Map(orderRows.map((o) => [o.id, o]));
  const itemsByOrder = new Map<string, typeof itemRows>();
  for (const item of itemRows) {
    const bucket = itemsByOrder.get(item.orderId);
    if (bucket) bucket.push(item);
    else itemsByOrder.set(item.orderId, [item]);
  }

  // Preserve the order the caller (the admin's selection) passed in, and
  // silently drop anything unpaid/missing rather than failing the whole batch.
  // buildInvoiceData can also throw on a single malformed order (e.g. a
  // legacy row with an incomplete shipping address, from before initCheckout
  // validated this server-side) — one bad row must not take down every other
  // PDF in the admin's selection, so each order gets its own try/catch
  // instead of one shared .map() that aborts on the first failure.
  const invoiceDataList = orderIds
    .map((id) => orderById.get(id))
    .filter((order) => order && order.invoiceNumber)
    .flatMap((order) => {
      try {
        return [
          buildInvoiceData(
            { ...order!, orderItems: itemsByOrder.get(order!.id) ?? [] },
            order!.invoiceNumber!,
          ),
        ];
      } catch (err) {
        console.error(
          `[admin] buildInvoiceData failed for order ${order!.orderNumber} in batch print — skipping:`,
          err,
        );
        return [];
      }
    });

  if (invoiceDataList.length === 0) {
    throw new ActionError(
      "None of the selected orders have an invoice yet — invoices are generated when payment is captured.",
    );
  }

  const pdf = await generateInvoicePdfBatch(invoiceDataList);

  // This reads full names, addresses, phone numbers, emails, and GSTINs for
  // up to MAX_BATCH_INVOICES orders and hands them back as a download —
  // every other mutating action in this file logs to the admin audit trail,
  // and a bulk PII export is exactly the kind of action that trail exists
  // for. No single entityId (this spans many orders), same "reorder"-style
  // batch shape as banner.reorder/category.reorder elsewhere in this repo.
  await logAdminAction(admin.id, "order.invoices_batch_print", "order", null, {
    orderIds,
    count: invoiceDataList.length,
  });

  return pdf;
}

// ── Stats (for admin dashboard) ──────────────────────────────────────────────

// daysBack: null means no date filter at all (all-time) — needed
// specifically so prepaidRevenue can be checked against Razorpay's own
// dashboard, which (per the merchant's own account) shows a lifetime total
// with no date range, not a rolling window. The default 30-day call and an
// all-time call are two genuinely different questions ("how's the last
// month going" vs "does our online total reconcile with Razorpay"), not the
// same number at two window sizes — keep both, don't collapse into one.
export async function getOrderStats(daysBack: number | null = 30) {
  await requireAdmin();

  const since =
    daysBack === null
      ? null
      : new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

  const rows = await db
    .select({
      id: orders.id,
      fulfillmentStatus: orders.fulfillmentStatus,
      paymentStatus: orders.paymentStatus,
      paymentMethod: orders.paymentMethod,
      total: orders.total,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .where(since ? gte(orders.createdAt, since) : undefined);

  const counts: Record<FulfillmentStatus, number> = {
    pending: 0,
    processing: 0,
    shipped: 0,
    out_for_delivery: 0,
    delivered: 0,
    cancelled: 0,
    returned: 0,
  };
  // Gross captured — every order that ever had a real Razorpay capture
  // (payment_status "paid", "refunded", AND "partially_refunded" all imply
  // that: only markOrderPaid ever sets any of them, and only from a real
  // payment.captured webhook). Previously this only summed "paid" orders,
  // which zeroed out a refund-touched order's ENTIRE value — including the
  // portion the customer never got back — understating real kept revenue on
  // every partially-refunded order, not just the refunded slice of it.
  //
  // A COD order also reaches "paid" here (on confirmed delivery, or when an
  // admin marks the cash as collected — see order_payment_status's own
  // comment) even though that money is never a Razorpay capture. Split out separately (prepaidRevenue/codRevenue below) rather
  // than silently folded into one number — found the hard way when this
  // combined total didn't match Razorpay's own dashboard and the gap turned
  // out to be exactly the COD cash total, not a real discrepancy.
  let grossCaptured = 0;
  let grossPrepaid = 0;
  let grossCod = 0;
  let paidCount = 0;
  const capturedOrderIds: string[] = [];
  const codOrderIds = new Set<string>();

  for (const row of rows) {
    counts[row.fulfillmentStatus] += 1;
    if (row.paymentStatus === "paid") paidCount += 1;
    if (["paid", "refunded", "partially_refunded"].includes(row.paymentStatus)) {
      grossCaptured += row.total;
      capturedOrderIds.push(row.id);
      if (row.paymentMethod === "cod") {
        grossCod += row.total;
        codOrderIds.add(row.id);
      } else {
        grossPrepaid += row.total;
      }
    }
  }

  // Subtract only what was actually refunded, joined to the SAME order
  // cohort above (not re-filtered by the refund event's own date) — a
  // refund can only happen after its order exists, so every refund on an
  // order in this window is itself within the window too; querying by
  // order id instead of independently re-filtering by refund date avoids a
  // latent boundary mismatch between the two date columns.
  let totalRefunded = 0;
  let prepaidRefunded = 0;
  let codRefunded = 0;
  if (capturedOrderIds.length > 0) {
    const refundRows = await db
      .select({ amountPaise: orderRefundEvents.amountPaise, orderId: orderRefundEvents.orderId })
      .from(orderRefundEvents)
      .where(inArray(orderRefundEvents.orderId, capturedOrderIds));
    for (const r of refundRows) {
      totalRefunded += r.amountPaise;
      if (codOrderIds.has(r.orderId)) codRefunded += r.amountPaise;
      else prepaidRefunded += r.amountPaise;
    }
  }

  return {
    daysBack,
    totalOrders: rows.length,
    paidOrders: paidCount,
    totalRevenue: grossCaptured - totalRefunded,
    // Compare prepaidRevenue against Razorpay's own dashboard — that's the
    // only slice of totalRevenue that ever actually passes through
    // Razorpay. codRevenue (cash collected by the courier) never will.
    prepaidRevenue: grossPrepaid - prepaidRefunded,
    codRevenue: grossCod - codRefunded,
    byFulfillmentStatus: counts,
  };
}
