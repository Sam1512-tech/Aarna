"use server";

import { and, desc, eq, isNull, like, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/lib/db";
import { requireAdmin } from "@/lib/actions/auth";
import { requestReversePickup, fetchWaybill, createShipment } from "@/lib/delhivery";
import { createRefund, razorpayApiErrorDetail } from "@/lib/razorpay";
import { insertCodRefundCreditNote, updateOrderRefundStatus } from "@/lib/db/queries/orders";
import { applyStockMovement } from "@/lib/db/queries/inventory";
import { postgresErrorCode } from "@/lib/db/postgres-error";
import { findRefundForReturn } from "@/lib/returns/existing-refund";
import { COD_REFERENCE_MAX, RAZORPAY_REFUND_ID_MAX } from "@/lib/returns/limits";
import {
  isManualShipmentRef,
  MANUAL_SHIPMENT_LIKE,
  MANUAL_SHIPMENT_PREFIX,
} from "@/lib/returns/manual-shipment";
import {
  cleanTemplateVariable,
  exchangeShippedMessage,
  NOTE_VARIABLE_MAX,
  qcFailedOutcomeLine,
  receivedMessage,
  rejectionMessageText,
  shippedViaText,
} from "@/lib/returns/messages";
import { getPaidPerItem } from "@/lib/returns/paid-amount";
import {
  notifyWhatsApp,
  firstNameFromAddress,
  rupees,
} from "@/lib/whatsapp/notify";
import type { AddressInput } from "@/lib/types";
import { ActionError } from "@/lib/action-error";
import { formatINR } from "@/lib/utils";
import { logAdminAction } from "@/lib/audit/log-admin-action";
import { alertAdminSuspiciousActivity } from "@/lib/security/alert-admin";

const FALLBACK_ITEM_WEIGHT_GRAMS = 450; // typical garment when variant has no weight

const { returns, orderItems, orders, orderRefundEvents, productVariants, products } = schema;

// Statuses updateReturnStatus will actually accept — "refunded" (only via
// markReturnQc) and "exchange_shipped"/"exchange_delivered" (only via
// createExchangeShipment / markExchangeShippedManually / the Delhivery status
// sync / markExchangeDeliveredManually) are deliberately
// excluded so an admin can't set them without the real side effect behind
// each actually happening.
const RETURN_STATUSES = [
  "requested",
  "approved",
  "rejected",
  "picked",
  "received",
] as const;
type ReturnStatus = (typeof RETURN_STATUSES)[number];

// Every status a return row can actually hold — broader than ReturnStatus
// above since this is what admin list filtering needs to match against, not
// what's manually settable.
type AnyReturnStatus =
  | ReturnStatus
  | "refunded"
  | "exchange_shipped"
  | "exchange_delivered"
  | "refund_pending";

// Once a return reaches any of these, updateReturnStatus must never write to
// it again — each is owned by a different, more specific action with its own
// real side effect (markReturnQc's refund/approval, createExchangeShipment's
// real Delhivery booking, or a closed rejection) and none of those side
// effects can be undone by silently regressing the status back to an earlier
// manual state. Found missing entirely in an adversarial review: without
// this, a stale second tab/session could call updateReturnStatus on a return
// createExchangeShipment was mid-flight on (its own claim writes outboundAwb
// but never locks or checks `status`), causing a real, already-booked
// Delhivery shipment to be silently orphaned when createExchangeShipment's
// own conditional final write then fails to match and rolls back — or, after
// the fact, regress an already-refunded/shipped/delivered request back to
// "received" and let it be QC-passed a second time (a second real Razorpay
// refund, a second real restock, or false "still preparing" copy shown to a
// customer whose swap already arrived).
const TERMINAL_RETURN_STATUSES = [
  "rejected",
  "refunded",
  "exchange_shipped",
  "exchange_delivered",
  // COD return awaiting the admin's manual "record COD refund sent"
  // confirmation (recordCodRefundSent) — the only action allowed to move it
  // further, same "each terminal status is owned by one specific action"
  // reasoning as the others in this list.
  "refund_pending",
] as const;

// ── Read ─────────────────────────────────────────────────────────────────────

export interface AdminReturnFilters {
  status?: AnyReturnStatus;
  type?: "return" | "exchange";
  page?: number;
  pageSize?: number;
}

export async function getAdminReturns(filters: AdminReturnFilters = {}) {
  await requireAdmin();

  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.max(1, Math.min(100, filters.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const conditions = [];
  if (filters.status) conditions.push(eq(returns.status, filters.status));
  if (filters.type) conditions.push(eq(returns.type, filters.type));
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [items, totalRows] = await Promise.all([
    db
      .select({
        id: returns.id,
        status: returns.status,
        type: returns.type,
        reason: returns.reason,
        reasonCategory: returns.reasonCategory,
        refundAmount: returns.refundAmount,
        photos: returns.photos,
        rejectionReason: returns.rejectionReason,
        adminNote: returns.adminNote,
        qcOutcome: returns.qcOutcome,
        createdAt: returns.createdAt,
        resolvedAt: returns.resolvedAt,
        // COD manual-refund fields — refundUpiId is where a refund_pending
        // return's money is headed; codRefundReference is the admin's own
        // optional note once recordCodRefundSent confirms it was sent.
        paymentMethod: orders.paymentMethod,
        refundUpiId: returns.refundUpiId,
        codRefundReference: returns.codRefundReference,
        orderId: orders.id,
        orderNumber: orders.orderNumber,
        productTitle: orderItems.productTitleSnapshot,
        variantLabel: orderItems.variantLabelSnapshot,
        sku: orderItems.skuSnapshot,
        orderItemId: orderItems.id,
        quantity: orderItems.quantity,
        lineTotal: orderItems.lineTotal,
        discount: orders.discount,
        // The courier pickup booked when the request was approved. Null on an
        // approved request means the booking failed and needs arranging by hand.
        reversePickupAwb: returns.delhiveryReversePickupId,
        // Exchange target — null for plain returns. Surfaced so an admin
        // can see, at every stage (not just at QC), whether there's
        // actually stock to send before committing to the swap.
        desiredProductTitle: products.title,
        desiredSize: productVariants.size,
        desiredColor: productVariants.color,
        desiredStock: productVariants.stock,
        // Outbound replacement shipment AWB — null until createExchangeShipment
        // actually books it (status "exchange_shipped"/"exchange_delivered").
        outboundAwb: returns.outboundAwb,
      })
      .from(returns)
      .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .leftJoin(productVariants, eq(productVariants.id, returns.desiredVariantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(whereClause)
      .orderBy(desc(returns.createdAt))
      .limit(pageSize)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(returns)
      .where(whereClause),
  ]);

  const paid = await getPaidPerItem(items.map((i) => ({ id: i.orderId, discount: i.discount })));

  return {
    items: items.map((i) => ({
      ...i,
      /** What the customer paid for the item, after any coupon. */
      paidAmount: paid.get(i.orderItemId) ?? i.lineTotal,
    })),
    total: totalRows[0]?.count ?? 0,
    page,
    pageSize,
  };
}

/** The most this request can refund: the amount fixed when it was raised or,
 *  for an old request without one, what was paid for the item. */
async function refundCeiling(
  r: {
    refundAmount: number | null;
    orderId: string;
    discount: number;
    orderItemId: string;
    lineTotal: number;
  },
  reader?: Parameters<typeof getPaidPerItem>[1],
): Promise<number> {
  if (r.refundAmount !== null) return r.refundAmount;
  const paid = await getPaidPerItem([{ id: r.orderId, discount: r.discount }], reader);
  return paid.get(r.orderItemId) ?? r.lineTotal;
}

// ── Mutate ───────────────────────────────────────────────────────────────────

export interface UpdateReturnStatusDetails {
  /** Required when status = "rejected". Value from ReturnRejectPicker's
   * REJECT_REASONS (e.g. "window_expired") — not re-validated against that
   * exact list server-side, same trust level as reasonCategory elsewhere in
   * this table. */
  rejectionReason?: string;
  /** Customer-visible explanation — required for rejectionReason "other". */
  adminNote?: string;
}

export async function updateReturnStatus(
  returnId: string,
  status: ReturnStatus,
  details?: UpdateReturnStatusDetails,
) {
  const admin = await requireAdmin();

  if (!RETURN_STATUSES.includes(status)) {
    throw new ActionError(`Invalid return status: ${status}`);
  }
  if (status === "rejected" && !details?.rejectionReason) {
    throw new ActionError("A rejection reason is required");
  }
  if (details?.rejectionReason === "other" && !details.adminNote?.trim()) {
    throw new ActionError("Add a note so the customer knows why");
  }

  // Pull the return + its order (for WhatsApp, refund-amount basis, and the
  // reverse-pickup address).
  const [row] = await db
    .select({
      status: returns.status,
      type: returns.type,
      refundAmount: returns.refundAmount,
      reversePickupAwb: returns.delhiveryReversePickupId,
      orderItemId: orderItems.id,
      lineTotal: orderItems.lineTotal,
      orderId: orders.id,
      discount: orders.discount,
      orderNumber: orders.orderNumber,
      phone: orders.phone,
      whatsappOptIn: orders.whatsappOptIn,
      shippingAddress: orders.shippingAddress,
    })
    .from(returns)
    .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(eq(returns.id, returnId))
    .limit(1);
  if (!row) throw new ActionError("Return not found");

  if ((TERMINAL_RETURN_STATUSES as readonly string[]).includes(row.status)) {
    throw new ActionError(
      `This request is already "${row.status}" and can't be changed from here.`,
    );
  }

  // "refunded" is set via markReturnQc (below); "rejected" ends the flow here.
  const resolved = status === "rejected";

  // Written only if the status is still the one read above: two clicks (or two
  // tabs) get one winner, and a request another action has since moved on
  // (refunded, shipped) is left alone. Must come before the pickup is booked,
  // so only the winner books one.
  const [updated] = await db
    .update(returns)
    .set({
      status,
      ...(resolved ? { resolvedAt: new Date() } : {}),
      ...(status === "rejected"
        ? {
            rejectionReason: details?.rejectionReason,
            adminNote: details?.adminNote?.trim() || null,
          }
        : {}),
    })
    .where(and(eq(returns.id, returnId), eq(returns.status, row.status)))
    .returning();

  if (!updated) {
    throw new ActionError(
      "This request's status changed while your update was in progress — refresh and try again.",
    );
  }

  revalidatePath("/studio/returns");
  revalidatePath("/account/returns");

  // A pickup already booked means this was approved before (then moved back and
  // approved again): the courier is coming and the customer already knows.
  if (status === "approved" && row.status !== "approved" && !row.reversePickupAwb) {
    await bookReversePickup(returnId, row);
    await notifyWhatsApp({
      orderId: row.orderId,
      phone: row.phone,
      whatsappOptIn: row.whatsappOptIn,
      templateKey: "return_approved",
      bodyValues: [firstNameFromAddress(row.shippingAddress), row.type, row.orderNumber],
    });
  }

  if (status === "rejected") {
    await notifyWhatsApp({
      orderId: row.orderId,
      phone: row.phone,
      whatsappOptIn: row.whatsappOptIn,
      templateKey: "return_rejected",
      bodyValues: [
        firstNameFromAddress(row.shippingAddress),
        row.type,
        row.orderNumber,
        rejectionMessageText(details?.rejectionReason, details?.adminNote),
      ],
    });
  }

  if (status === "received" && row.status !== "received") {
    // A different template per kind of request: `return_received` promises a
    // refund in its fixed Meta-approved text, which is wrong for an exchange —
    // those get `exchange_received` instead. See lib/returns/messages.ts.
    await notifyWhatsApp({
      orderId: row.orderId,
      phone: row.phone,
      whatsappOptIn: row.whatsappOptIn,
      ...receivedMessage(row.type, {
        firstName: firstNameFromAddress(row.shippingAddress),
        orderNumber: row.orderNumber,
        refundText: rupees(await refundCeiling(row)),
      }),
    });
  }

  await logAdminAction(admin.id, "return.status_update", "return", returnId, {
    status,
    ...details,
  });

  return updated;
}

/**
 * Asks Delhivery to collect the piece from the customer and notes the pickup
 * number on the return. Never throws: the approval stands either way, and the
 * returns page tells the admin when an approved request has no pickup.
 */
async function bookReversePickup(
  returnId: string,
  row: { orderNumber: string; shippingAddress: unknown },
): Promise<void> {
  let waybill: string | undefined;
  try {
    const address = row.shippingAddress as AddressInput;
    ({ waybill } = await requestReversePickup({
      orderNumber: row.orderNumber,
      customerName: address.fullName,
      customerAddress: [address.line1, address.line2].filter(Boolean).join(", "),
      customerPincode: address.pincode,
      customerCity: address.city,
      customerState: address.state,
      customerPhone: address.phone,
    }));
  } catch (err) {
    console.error(`[returns] reverse pickup booking failed for ${returnId}:`, err);
    return;
  }

  try {
    await db
      .update(returns)
      .set({ delhiveryReversePickupId: waybill })
      .where(eq(returns.id, returnId));
  } catch (err) {
    console.error(`[returns] pickup ${waybill} booked for ${returnId} but not saved:`, err);
    await alertAdminSuspiciousActivity({
      event: "Return pickup booked but not saved",
      detail: `Delhivery will collect the return for order ${row.orderNumber} (pickup ${waybill}), but saving that number failed. The returns page will say no pickup is booked. Don't book another one.`,
    }).catch((alertErr) => {
      console.error("[returns] unsaved-pickup alert failed:", alertErr);
    });
  }
}

export interface MarkReturnQcInput {
  outcome: "pass" | "fail";
  /** % of the stored refund amount to actually refund on a fail. 0-100.
   * Ignored when partialAmountPaise is given. */
  partialPercent?: number;
  /** Exact amount to refund on a fail, in paise — an alternative to
   * partialPercent for when the admin has a specific figure in mind (a
   * goodwill amount, a part-cost deduction) rather than a round percentage.
   * Takes priority over partialPercent when both are somehow present.
   * Bounds-checked against the return's actual refund basis inside the
   * transaction below, once that amount is known. */
  partialAmountPaise?: number;
  note?: string;
}

/**
 * Records the inspection outcome once a return/exchange reaches "received"
 * — matches ReturnQcPanel's contract. A pass on a return (or a fail, at
 * whatever percentage) issues an actual Razorpay refund; a pass on an
 * exchange ships the swap instead (refundAmount 0, no Razorpay call) — the
 * account UI already relabels "refunded" as "swap on the way" for
 * exchanges, so no new return_status value is needed for that path.
 */
export async function markReturnQc(returnId: string, input: MarkReturnQcInput) {
  const admin = await requireAdmin();

  if (input.outcome === "fail" && (!input.note || input.note.trim().length < 10)) {
    throw new ActionError("A note (min 10 characters) is required when QC fails");
  }
  if (
    input.partialPercent !== undefined &&
    (!Number.isFinite(input.partialPercent) ||
      input.partialPercent < 0 ||
      input.partialPercent > 100)
  ) {
    throw new ActionError("Partial refund percent must be between 0 and 100");
  }
  if (
    input.partialAmountPaise !== undefined &&
    (!Number.isFinite(input.partialAmountPaise) || input.partialAmountPaise < 0)
  ) {
    throw new ActionError("Refund amount must be a valid, non-negative amount");
  }

  // The read, the Razorpay refund call, and the status write all happen
  // inside one transaction with the return row locked (SELECT ... FOR
  // UPDATE) — closing a real race where two concurrent QC submissions (an
  // admin double-clicking "Pass" on a slow connection, or two open tabs)
  // could both read status "received" before either write landed, and both
  // call Razorpay's refund endpoint for the same return. A second
  // concurrent call now blocks on the lock until the first transaction
  // commits, then reads status "refunded" and correctly fails the guard
  // below instead of ever reaching Razorpay a second time. This briefly
  // locks the joined order/order-item rows too (FOR UPDATE with a join
  // locks every joined table by default) — acceptable for a low-frequency
  // admin action, not a customer-facing hot path.
  //
  // That join-wide lock has a second, load-bearing effect this comment used
  // to not mention: it also locks the `orders` row for this whole
  // transaction, including across the Razorpay `createRefund()` call below.
  // recordRefund (lib/db/queries/orders.ts), triggered by Razorpay's
  // refund.processed webhook, takes its own `FOR UPDATE` on that same order
  // row as its very first statement — so it necessarily queues behind this
  // transaction and can only start once the `returns.razorpayRefundId` write
  // below has committed. That's what guarantees recordRefund's credit-note
  // "precise match" query (matching a `returns` row by razorpayRefundId)
  // never runs before this write lands. Narrowing this lock (e.g.
  // `.for("update", { of: [returns] })`, a natural-looking optimization to
  // stop blocking unrelated order reads while waiting on Razorpay) would
  // silently remove that guarantee — recordRefund would then fall into its
  // (non-catastrophic, needsReview-flagged) fallback path instead, but only
  // sometimes and without any signal that the ordering assumption broke.
  const { row, updated, finalRefund } = await db.transaction(async (tx) => {
    const [r] = await tx
      .select({
        status: returns.status,
        type: returns.type,
        desiredVariantId: returns.desiredVariantId,
        refundAmount: returns.refundAmount,
        orderItemId: orderItems.id,
        lineTotal: orderItems.lineTotal,
        variantId: orderItems.variantId,
        quantity: orderItems.quantity,
        orderId: orders.id,
        discount: orders.discount,
        orderNumber: orders.orderNumber,
        phone: orders.phone,
        whatsappOptIn: orders.whatsappOptIn,
        shippingAddress: orders.shippingAddress,
        razorpayPaymentId: orders.razorpayPaymentId,
        paymentMethod: orders.paymentMethod,
        refundUpiId: returns.refundUpiId,
      })
      .from(returns)
      .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(eq(returns.id, returnId))
      .for("update");
    if (!r) throw new ActionError("Return not found");
    if (r.status !== "received") {
      throw new ActionError("QC can only be recorded once the item has been received");
    }

    // An exchange QC pass is the moment we commit to shipping a replacement
    // — re-check the desired variant's stock right now, not just at the
    // original request. The gap between a customer requesting an exchange
    // and QC actually passing (approval + reverse-transit + inspection time)
    // can be days; the desired size can sell out to someone else in that
    // window with nothing flagging it, since outbound swap shipping is
    // still a fully manual step (see the restock comment below). Blocking
    // here — rather than only warning — matches "pass" meaning "the swap
    // ships": QC can still be marked pass once the admin has actually
    // restocked/reserved a replacement, or the admin can fail QC instead.
    if (input.outcome === "pass" && r.type === "exchange" && r.desiredVariantId) {
      const [desired] = await tx
        .select({ stock: productVariants.stock })
        .from(productVariants)
        .where(eq(productVariants.id, r.desiredVariantId))
        .limit(1);
      if (!desired || desired.stock <= 0) {
        throw new ActionError(
          "The requested replacement size/colour is out of stock — resolve that before passing QC (restock it, or fail QC and contact the customer).",
        );
      }
    }

    const baseRefund = await refundCeiling(r, tx);
    if (input.outcome === "fail" && input.partialAmountPaise !== undefined && input.partialAmountPaise > baseRefund) {
      throw new ActionError(
        `Refund amount can't exceed ₹${(baseRefund / 100).toFixed(2)} for this item`,
      );
    }
    const computedRefund =
      input.outcome === "pass"
        ? r.type === "exchange"
          ? 0
          : baseRefund
        : input.partialAmountPaise !== undefined
          ? // Rounded defensively — the UI always sends a whole-paise value,
            // but createRefund() below hands this straight to Razorpay's
            // API, which expects an integer; never send it a fractional
            // amount from a hand-crafted call.
            Math.round(input.partialAmountPaise)
          : Math.round((baseRefund * (input.partialPercent ?? 0)) / 100);

    // An earlier try may have sent the money and then failed to save. Checked
    // even when this result refunds nothing, for the same reason.
    const alreadySent = r.razorpayPaymentId
      ? await findRefundForReturn(r.razorpayPaymentId, returnId)
      : null;
    if (alreadySent && alreadySent.amount !== computedRefund) {
      throw new ActionError(
        `Razorpay has already refunded ${formatINR(alreadySent.amount)} for this request (${alreadySent.id}), but the result you're saving comes to ${formatINR(computedRefund)}. Nothing was sent or saved. Enter the result that matches the refund already made.`,
      );
    }

    // Issue the actual refund before touching our own records — money
    // actually moving is the part that can't be silently "marked done" if it
    // didn't happen. A COD order has no Razorpay payment to refund against
    // at all — that used to be treated as an unexpected data problem
    // (hard-throw, "refund manually"), but for COD it's the normal, expected
    // case: parked at refund_pending awaiting the admin's manual UPI
    // transfer + recordCodRefundSent confirmation, rather than blocking QC
    // entirely.
    let razorpayRefundId: string | undefined;
    let codRefundPending = false;
    if (computedRefund > 0) {
      if (alreadySent) {
        razorpayRefundId = alreadySent.id;
      } else if (r.razorpayPaymentId) {
        let refund: Awaited<ReturnType<typeof createRefund>>;
        try {
          refund = await createRefund(r.razorpayPaymentId, computedRefund, {
            returnId,
            orderNumber: r.orderNumber,
          });
        } catch (err) {
          // Surface Razorpay's own rejection reason (safe to show — it's
          // their explanation of why THIS refund was refused, not internal
          // system detail) instead of letting it fall through as a generic,
          // undiagnosable "Couldn't submit QC". Anything that isn't a
          // recognized API-rejection shape (a network failure, a timeout)
          // rethrows unchanged and stays masked, same as before this fix.
          const detail = razorpayApiErrorDetail(err);
          if (detail) {
            throw new ActionError(
              `Razorpay refused this refund${detail.code ? ` (${detail.code})` : ""}: ${detail.description}`,
            );
          }
          throw err;
        }
        razorpayRefundId = refund.id;
      } else if (r.paymentMethod === "cod") {
        codRefundPending = true;
      } else {
        // Not COD and no Razorpay payment on record — still a genuine
        // data problem, not something to silently park.
        throw new ActionError("No Razorpay payment on this order — refund manually");
      }
    }

    const nextStatus = codRefundPending ? "refund_pending" : "refunded";

    const [u] = await tx
      .update(returns)
      .set({
        status: nextStatus,
        qcOutcome: input.outcome,
        refundAmount: computedRefund,
        adminNote: input.note?.trim() || null,
        ...(razorpayRefundId ? { razorpayRefundId } : {}),
        // Not resolved yet if a COD refund is still just parked — no money
        // has moved. resolvedAt is set for real once recordCodRefundSent
        // confirms it was actually sent.
        ...(nextStatus === "refunded" ? { resolvedAt: new Date() } : {}),
      })
      .where(eq(returns.id, returnId))
      .returning();

    // Normally Razorpay's webhook works out the order's refund status once this
    // commits. For a refund it has already told us about, it won't come again.
    if (alreadySent) await updateOrderRefundStatus(tx, { id: r.orderId, discount: r.discount });

    return { row: r, updated: u, finalRefund: computedRefund };
  });

  revalidatePath("/studio/returns");
  revalidatePath("/account/returns");

  if (input.outcome === "pass") {
    // The piece is physically back and passed inspection — restock the
    // *returned* variant.
    await applyStockMovement(
      [{ variantId: row.variantId, quantity: row.quantity }],
      1,
      "return",
      row.orderNumber,
    ).catch((err) => {
      console.error("[returns] restock on QC pass failed:", err);
    });
  }

  if (input.outcome === "fail") {
    // Covers both a partial refund and a full deduction — previously a full
    // deduction (finalRefund 0) sent no WhatsApp message at all.
    // Wording depends on return vs. exchange — an exchange customer never
    // asked for a refund, so it must not be framed around one.
    const refundLine = qcFailedOutcomeLine(
      row.type,
      finalRefund,
      rupees(finalRefund),
      row.paymentMethod,
    );
    await notifyWhatsApp({
      orderId: row.orderId,
      phone: row.phone,
      whatsappOptIn: row.whatsappOptIn,
      templateKey: "return_qc_failed",
      bodyValues: [
        firstNameFromAddress(row.shippingAddress),
        row.orderNumber,
        cleanTemplateVariable(
          input.note?.trim() || "The item didn't pass our quality check.",
          NOTE_VARIABLE_MAX,
        ),
        refundLine,
      ],
    });
  }
  // Nothing on a pass. A refund announces itself when the money really moves:
  // Razorpay's webhook (refund.processed) for a prepaid order, and
  // recordCodRefundSent for a COD one. Sending refund_processed here as well
  // gave every prepaid customer the same message twice. An exchange's message
  // is the "on its way" one, when it ships.

  await logAdminAction(admin.id, "return.qc", "return", returnId, {
    outcome: input.outcome,
    partialPercent: input.partialPercent,
  });

  return updated;
}

/**
 * Closes the loop on a COD return markReturnQc parked at "refund_pending" —
 * there's no Razorpay payment to refund against for a COD order, so the
 * admin sends the money by hand via UPI (to the customer-supplied
 * refundUpiId) and confirms it here once actually sent. No payout API
 * integration; this only records that it happened.
 *
 * Race-safe the same way markReturnQc is: a locked read (SELECT ... FOR
 * UPDATE) followed by an explicit status check inside the transaction — a
 * concurrent second call (double-click, two admin tabs) blocks on the row
 * lock until the first commits, then re-reads status "refunded" and
 * correctly fails the check instead of ever generating a second credit note
 * or re-sending the refund-processed notification.
 *
 * Also records the refund against the ORDER, not just the return —
 * inserting an order_refund_events row and flipping orders.paymentStatus to
 * "refunded"/"partially_refunded" once the cumulative refunded total
 * actually covers the order, exactly mirroring what recordRefund
 * (lib/db/queries/orders.ts) already does for a real Razorpay refund. Both
 * writes happen inside this same locked transaction, atomically with the
 * return's own status flip — without this, getOrderStats's revenue calc
 * (which nets grossCaptured against order_refund_events) would never learn
 * a COD order was refunded and would overstate revenue by the refunded
 * amount forever, and every other surface that reads orders.paymentStatus
 * (the invoice PDF, the admin order list/detail, both accountant reports,
 * the customer's own order list) would keep showing "Paid" indefinitely.
 */
export async function recordCodRefundSent(
  returnId: string,
  input: { reference?: string },
): Promise<{ ok: true }> {
  const admin = await requireAdmin();

  const reference = input.reference?.trim() || null;
  if (reference && reference.length > COD_REFERENCE_MAX) {
    throw new ActionError(`Keep the reference to ${COD_REFERENCE_MAX} characters`);
  }

  const row = await db.transaction(async (tx) => {
    const [r] = await tx
      .select({
        status: returns.status,
        refundAmount: returns.refundAmount,
        refundUpiId: returns.refundUpiId,
        orderItemId: returns.orderItemId,
        orderId: orders.id,
        discount: orders.discount,
        orderNumber: orders.orderNumber,
        phone: orders.phone,
        whatsappOptIn: orders.whatsappOptIn,
        shippingAddress: orders.shippingAddress,
      })
      .from(returns)
      .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(eq(returns.id, returnId))
      .for("update");
    if (!r) throw new ActionError("Return not found");
    if (r.status !== "refund_pending") {
      throw new ActionError(
        `This return is "${r.status}", not awaiting a COD refund confirmation`,
      );
    }

    await tx
      .update(returns)
      .set({
        status: "refunded",
        resolvedAt: new Date(),
        codRefundReference: reference,
      })
      .where(eq(returns.id, returnId));

    const refundAmount = r.refundAmount ?? 0;
    if (refundAmount > 0) {
      await tx.insert(orderRefundEvents).values({
        orderId: r.orderId,
        razorpayRefundId: null,
        amountPaise: refundAmount,
      });

      // After this return's own "refunded" write above, so its return-shipping
      // fee is counted.
      await updateOrderRefundStatus(tx, { id: r.orderId, discount: r.discount });
    }

    return r;
  });

  // Credit note + notification are best-effort, same "the money already
  // moved, don't let a downstream hiccup look like the whole action failed"
  // rule ensureCreditNoteForRefund's own caller follows — the refund_pending
  // -> refunded transition above is already committed and durable.
  try {
    await insertCodRefundCreditNote({
      orderId: row.orderId,
      returnId,
      orderItemId: row.orderItemId,
      amountRefundedPaise: row.refundAmount ?? 0,
    });
  } catch (err) {
    console.error(`[returns] COD refund credit note generation failed for return ${returnId}:`, err);
    await alertAdminSuspiciousActivity({
      event: "Credit note generation failed after a COD refund was confirmed sent",
      detail: `Return ${returnId} on order ${row.orderNumber} was confirmed refunded via UPI, but generating its GST credit note failed. The refund itself is real and recorded — a credit note needs to be created by hand. Error: ${err instanceof Error ? err.message : String(err)}`,
    }).catch((alertErr) => {
      console.error("[returns] COD refund credit-note-failure alert itself failed:", alertErr);
    });
  }

  if ((row.refundAmount ?? 0) > 0) {
    await notifyWhatsApp({
      orderId: row.orderId,
      phone: row.phone,
      whatsappOptIn: row.whatsappOptIn,
      templateKey: "refund_processed",
      bodyValues: [
        firstNameFromAddress(row.shippingAddress),
        rupees(row.refundAmount ?? 0),
        row.orderNumber,
        "2–3 business days",
      ],
    });
  }

  revalidatePath("/studio/returns");
  revalidatePath("/account/returns");

  await logAdminAction(admin.id, "return.record_cod_refund_sent", "return", returnId, {
    reference: input.reference,
  });

  return { ok: true };
}

export interface RecordExternalRefundInput {
  outcome: "pass" | "fail";
  /**
   * Required when outcome is "fail" — the actual amount (in paise) that was
   * refunded externally. A "pass" always uses the return's own stored
   * refundAmount, the same full-refund basis a live QC pass would use — mirrors recordCodRefundSent trusting
   * that same stored amount rather than re-deriving it.
   */
  refundAmountPaise?: number;
  razorpayRefundId?: string;
  note: string;
}

/**
 * Reconciles a return whose refund already happened OUTSIDE markReturnQc —
 * e.g. issued directly via the Razorpay dashboard instead of through QC.
 * Never calls Razorpay: doing so would either double-refund or (more
 * likely) be rejected outright since the payment's already been refunded —
 * exactly the confusing, hard-to-diagnose failure this project hit on a
 * real order (AARNA-001126) before this action existed. This only records
 * what already happened.
 *
 * Deliberately a separate action from markReturnQc, not a flag on it — same
 * "each real side effect owned by one specific action" reasoning as
 * recordCodRefundSent/createExchangeShipment (see TERMINAL_RETURN_STATUSES'
 * own comment above): a checkbox buried in the live refund form risks being
 * mis-clicked on a return that should actually get a real refund, silently
 * marking it "refunded" without ever refunding the customer. A wholly
 * separate action + its own clearly-labeled form is much harder to reach by
 * accident.
 *
 * Sends no WhatsApp notification — this is reconciling something that
 * already happened (often weeks earlier, per the AARNA-001126 precedent),
 * not a live event; a "your refund has been processed" message today about
 * an old refund would just confuse the customer.
 *
 * Scoped to plain returns only for now — an exchange whose QC failed can
 * also carry a real refund in principle, but every real case seen so far
 * has been a plain return; extend this if that combination actually comes
 * up rather than building for it speculatively now.
 */
export async function recordReturnRefundedExternally(
  returnId: string,
  input: RecordExternalRefundInput,
) {
  const admin = await requireAdmin();

  const note = input.note?.trim() ?? "";
  if (note.length < 10) {
    throw new ActionError("A note (min 10 characters) explaining what happened is required");
  }
  const razorpayRefundId = input.razorpayRefundId?.trim() || null;
  if (razorpayRefundId && razorpayRefundId.length > RAZORPAY_REFUND_ID_MAX) {
    throw new ActionError(
      "That's too long for a Razorpay refund ID. It looks like rfnd_TK2wkan7GATNY9.",
    );
  }

  const { row, updated } = await db.transaction(async (tx) => {
    const [r] = await tx
      .select({
        status: returns.status,
        type: returns.type,
        refundAmount: returns.refundAmount,
        razorpayRefundId: returns.razorpayRefundId,
        orderItemId: orderItems.id,
        lineTotal: orderItems.lineTotal,
        variantId: orderItems.variantId,
        quantity: orderItems.quantity,
        orderId: orders.id,
        discount: orders.discount,
        paymentMethod: orders.paymentMethod,
        orderNumber: orders.orderNumber,
      })
      .from(returns)
      .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(eq(returns.id, returnId))
      .for("update");
    if (!r) throw new ActionError("Return not found");
    if (r.type !== "return") {
      throw new ActionError(
        "Exchanges don't have a refund to record this way — use the outbound shipment options instead",
      );
    }
    // A COD refund recorded here would skip the refund record and credit note
    // that recordCodRefundSent makes, so the order would go on showing as paid.
    if (r.paymentMethod === "cod") {
      throw new ActionError(
        "This order was Cash on Delivery, so there's no Razorpay refund to record. Record the inspection result first, then confirm the UPI refund you sent.",
      );
    }
    if (r.status !== "received") {
      throw new ActionError("This can only be recorded once the item has been received");
    }

    const baseRefund = await refundCeiling(r, tx);
    let refundAmount: number;
    if (input.outcome === "pass") {
      refundAmount = baseRefund;
    } else {
      if (
        input.refundAmountPaise === undefined ||
        !Number.isFinite(input.refundAmountPaise) ||
        input.refundAmountPaise < 0 ||
        input.refundAmountPaise > baseRefund
      ) {
        throw new ActionError(
          `Enter the amount actually refunded, between ₹0 and ₹${(baseRefund / 100).toFixed(2)}`,
        );
      }
      refundAmount = input.refundAmountPaise;
    }

    const [u] = await tx
      .update(returns)
      .set({
        status: "refunded",
        qcOutcome: input.outcome,
        refundAmount,
        razorpayRefundId: razorpayRefundId ?? r.razorpayRefundId,
        adminNote: note,
        resolvedAt: new Date(),
      })
      .where(eq(returns.id, returnId))
      .returning();

    // The refund itself was recorded when Razorpay told us about it, before
    // this return was settled, so the order's status was worked out without it.
    await updateOrderRefundStatus(tx, { id: r.orderId, discount: r.discount });

    return { row: r, updated: u };
  }).catch((err: unknown) => {
    if (postgresErrorCode(err) === "23505") {
      throw new ActionError("That Razorpay refund ID is already recorded on another return");
    }
    throw err;
  });

  revalidatePath("/studio/returns");
  revalidatePath("/account/returns");

  if (input.outcome === "pass") {
    // Best-effort, same reasoning as every other restock call in this
    // file: the refund already genuinely happened, a bookkeeping failure
    // here shouldn't look like the whole reconciliation failed.
    await applyStockMovement(
      [{ variantId: row.variantId, quantity: row.quantity }],
      1,
      "return",
      row.orderNumber,
    ).catch((err) => {
      console.error(
        `[returns] restock after recording an external refund failed (return ${returnId}):`,
        err,
      );
    });
  }

  await logAdminAction(admin.id, "return.record_external_refund", "return", returnId, {
    outcome: input.outcome,
    razorpayRefundId: input.razorpayRefundId,
  });

  return updated;
}

// ── Exchange outbound shipment ──────────────────────────────────────────────

/**
 * Books the outbound Delhivery shipment for a passed exchange's replacement
 * piece — the "send the customer their new size/colour" half of an
 * exchange, previously entirely manual (see CLAUDE.md's Jul 18 status
 * notes). Deliberately its own action, not folded into markReturnQc's pass
 * branch, for the same reason createDelhiveryShipment (lib/actions/admin/
 * orders.ts) is a separate action from markOrderPaid: this is a real,
 * slow, synchronous external API call, and nesting it inside another
 * transaction (markReturnQc's Razorpay-refund transaction) would hold that
 * transaction's lock open across it and roll back a real database write on
 * a transient failure. Mirrors createDelhiveryShipment's exact pattern —
 * atomically claim BEFORE calling Delhivery, conditional final write,
 * rollback-on-failure, and an admin alert if the return's state changes out
 * from under the claim while the API call is in flight.
 */
export async function createExchangeShipment(returnId: string) {
  const admin = await requireAdmin();

  const [row] = await db
    .select({
      status: returns.status,
      type: returns.type,
      outboundAwb: returns.outboundAwb,
      desiredVariantId: returns.desiredVariantId,
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      phone: orders.phone,
      whatsappOptIn: orders.whatsappOptIn,
      quantity: orderItems.quantity,
      shippingAddress: orders.shippingAddress,
      total: orders.total,
    })
    .from(returns)
    .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(eq(returns.id, returnId))
    .limit(1);
  if (!row) throw new ActionError("Return not found");

  if (row.type !== "exchange") {
    throw new ActionError("Only exchanges have an outbound shipment to create");
  }
  if (row.status !== "refunded") {
    throw new ActionError(
      `Cannot ship a replacement while the request is "${row.status}" — QC must pass first`,
    );
  }
  if (row.outboundAwb) {
    throw new ActionError(`Shipment already exists (AWB ${row.outboundAwb})`);
  }
  if (!row.desiredVariantId) {
    throw new ActionError("No replacement variant was chosen for this exchange");
  }

  const [desired] = await db
    .select({
      stock: productVariants.stock,
      weightGrams: productVariants.weightGrams,
    })
    .from(productVariants)
    .where(eq(productVariants.id, row.desiredVariantId))
    .limit(1);
  if (!desired || desired.stock <= 0) {
    // Re-checked here on top of markReturnQc's own pass-time check — the
    // gap between QC passing and an admin actually clicking "ship" is
    // another window the desired size/colour can sell out in, exactly the
    // same reasoning as the QC-time check.
    throw new ActionError(
      "The requested replacement size/colour is out of stock — restock it before shipping.",
    );
  }

  // Atomically claim BEFORE calling Delhivery's real waybill+manifest API —
  // same reasoning as createDelhiveryShipment: the guard checks above are
  // just a friendly-error fast path, not a lock. Only the request whose
  // WHERE clause still matches (outbound_awb still NULL, status still
  // "refunded") claims the return with a "PENDING" sentinel; a second
  // near-simultaneous click gets zero rows back and aborts before ever
  // touching Delhivery.
  const claimed = await db
    .update(returns)
    .set({ outboundAwb: "PENDING" })
    .where(
      and(
        eq(returns.id, returnId),
        isNull(returns.outboundAwb),
        eq(returns.status, "refunded"),
      ),
    )
    .returning({ id: returns.id });

  if (claimed.length === 0) {
    throw new ActionError(
      "Shipment creation is already in progress for this request — refresh and try again",
    );
  }

  const address = row.shippingAddress as AddressInput;

  try {
    const weightGrams = Math.max(
      (desired.weightGrams ?? FALLBACK_ITEM_WEIGHT_GRAMS) * row.quantity,
      100,
    );

    const requestedWaybill = await fetchWaybill();

    // createShipment validates Delhivery's response and throws if the
    // shipment was actually rejected — the returned waybill is what
    // Delhivery confirmed, trusted over requestedWaybill as the source of
    // truth for what was really created.
    const { waybill } = await createShipment({
      orderNumber: `${row.orderNumber}-EXC`,
      waybill: requestedWaybill,
      name: address.fullName,
      address: [address.line1, address.line2].filter(Boolean).join(", "),
      pincode: address.pincode,
      city: address.city,
      state: address.state,
      phone: address.phone,
      // A replacement swap carries no new payment — Delhivery still wants a
      // declared parcel value for insurance/liability purposes, so the
      // original order's total stands in (there's no per-item price
      // breakdown worth the complexity here for a same-product size/colour
      // swap).
      totalAmount: Math.round(row.total / 100),
      weightGrams,
      // Explicit regardless of the original order's paymentMethod — an
      // exchange shipment never itself collects cash (the item was already
      // paid for, or is COD-pending on the original order; either way,
      // nothing is due on this replacement parcel).
      paymentMode: "Prepaid",
    });

    // Conditional on both the "PENDING" claim AND status still being
    // "refunded" — the claim above only stops a second createExchangeShipment
    // call from racing this one; it does nothing to stop some other action
    // changing this return's status while the slow Delhivery call above was
    // in flight.
    const [updated] = await db
      .update(returns)
      .set({ outboundAwb: waybill, status: "exchange_shipped", resolvedAt: new Date() })
      .where(
        and(
          eq(returns.id, returnId),
          eq(returns.outboundAwb, "PENDING"),
          eq(returns.status, "refunded"),
        ),
      )
      .returning();

    if (!updated) {
      console.error(
        `[returns] createExchangeShipment: return ${returnId} changed state before the final write — a real Delhivery shipment (AWB ${waybill}) was booked but NOT recorded.`,
      );
      await alertAdminSuspiciousActivity({
        event: "Exchange shipment booked for a return that changed state mid-request",
        detail: `Return ${returnId} (order ${row.orderNumber}): a real Delhivery shipment (AWB ${waybill}) was just booked, but the return's status changed while that call was in progress, so the AWB was deliberately NOT saved. The shipment is real and needs manual reconciliation: check Delhivery's panel and /studio/returns.`,
      }).catch((alertErr) => {
        console.error("[returns] createExchangeShipment reconciliation alert failed:", alertErr);
      });
      throw new ActionError(
        `A Delhivery shipment (AWB ${waybill}) was created, but this request's status changed while that was in progress — it was not recorded and needs manual reconciliation. Check Delhivery's panel.`,
      );
    }

    // Decrement the replacement variant's stock now that it's genuinely
    // going out the door — best-effort, logged rather than blocking: the
    // real shipment already exists regardless of whether this bookkeeping
    // write succeeds.
    await applyStockMovement(
      [{ variantId: row.desiredVariantId, quantity: row.quantity }],
      -1,
      "sale",
      row.orderNumber,
    ).catch((err) => {
      console.error(
        `[returns] stock decrement for exchange shipment failed (return ${returnId}, variant ${row.desiredVariantId}):`,
        err,
      );
    });

    // The replacement is booked and recorded — tell the customer. Sent only
    // from here, after the conditional write above succeeded, so a shipment
    // that was booked but not recorded (the reconciliation-alert path) never
    // announces itself. notifyWhatsApp never throws, so this can't turn a
    // recorded shipment into a failed action.
    await notifyWhatsApp({
      orderId: row.orderId,
      phone: row.phone,
      whatsappOptIn: row.whatsappOptIn,
      ...exchangeShippedMessage({
        firstName: firstNameFromAddress(row.shippingAddress),
        orderNumber: row.orderNumber,
        via: shippedViaText({ kind: "delhivery", awb: waybill }),
      }),
    });

    revalidatePath("/studio/returns");
    revalidatePath("/account/returns");

    await logAdminAction(admin.id, "return.ship_exchange", "return", returnId, {
      awbNumber: updated.outboundAwb,
    });

    return updated;
  } catch (err) {
    // The Delhivery call (or something after it) failed — clear the
    // "PENDING" claim back to NULL so the request doesn't sit permanently
    // looking like it has a shipment when it doesn't, and so a retry can
    // actually claim it again. Only clears it if it's still our sentinel —
    // never clobber a real AWB that landed some other way.
    await db
      .update(returns)
      .set({ outboundAwb: null })
      .where(and(eq(returns.id, returnId), eq(returns.outboundAwb, "PENDING")))
      .catch((rollbackErr) => {
        console.error(
          `[returns] failed to roll back PENDING outbound-AWB claim for return ${returnId} after shipment creation failure:`,
          rollbackErr,
        );
        alertAdminSuspiciousActivity({
          event: "Exchange stuck with a PENDING shipment claim after a failed rollback",
          detail: `Return ${returnId} (order ${row.orderNumber}): shipment creation failed and the follow-up cleanup also failed, so the request is now stuck showing a shipment claim it doesn't really have — "Ship replacement" won't reappear for it. Needs a manual outbound_awb reset on the returns row, or coordinate the swap outside the system.`,
        }).catch((alertErr) => {
          console.error("[returns] rollback-failure alert itself failed:", alertErr);
        });
      });
    throw err;
  }
}

// A manually-recorded outbound reference is stored in the same outboundAwb
// column a real Delhivery waybill uses (no schema change — same pragmatic
// reuse this table already does for codRefundReference), tagged with
// MANUAL_SHIPMENT_PREFIX (lib/returns/manual-shipment.ts) so the admin UI can
// tell the two apart and never render a Delhivery tracking link for a
// shipment Delhivery never actually booked, and the tracking sweep skips it.

/**
 * Records an exchange's replacement as shipped by some means outside
 * Delhivery — e.g. an in-city order handed to Porter or another local
 * courier, or delivered in person. Same moment as createExchangeShipment
 * (a passed exchange, still owed its outbound shipment) and the same
 * guards/atomic-claim pattern, just without ever calling Delhivery: nothing
 * here should differ from a real Delhivery-booked shipment except which
 * carrier actually delivered it and that outboundAwb holds a plain
 * reference instead of a real waybill.
 */
export async function markExchangeShippedManually(
  returnId: string,
  input: { carrier: string; trackingReference?: string },
) {
  const admin = await requireAdmin();

  const carrier = input.carrier.trim();
  if (!carrier) {
    throw new ActionError("Carrier / method is required (e.g. Porter, hand-delivered)");
  }

  const [row] = await db
    .select({
      status: returns.status,
      type: returns.type,
      outboundAwb: returns.outboundAwb,
      desiredVariantId: returns.desiredVariantId,
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      phone: orders.phone,
      whatsappOptIn: orders.whatsappOptIn,
      shippingAddress: orders.shippingAddress,
      quantity: orderItems.quantity,
    })
    .from(returns)
    .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(eq(returns.id, returnId))
    .limit(1);
  if (!row) throw new ActionError("Return not found");

  if (row.type !== "exchange") {
    throw new ActionError("Only exchanges have an outbound shipment to record");
  }
  if (row.status !== "refunded") {
    throw new ActionError(
      `Cannot record a shipment while the request is "${row.status}" — QC must pass first`,
    );
  }
  if (row.outboundAwb) {
    throw new ActionError(`Shipment already exists (${row.outboundAwb})`);
  }
  if (!row.desiredVariantId) {
    throw new ActionError("No replacement variant was chosen for this exchange");
  }

  const [desired] = await db
    .select({ stock: productVariants.stock })
    .from(productVariants)
    .where(eq(productVariants.id, row.desiredVariantId))
    .limit(1);
  if (!desired || desired.stock <= 0) {
    // Same re-check createExchangeShipment does — the desired size/colour
    // can still have sold out between QC passing and this being recorded,
    // manual courier or not.
    throw new ActionError(
      "The requested replacement size/colour is out of stock — restock it before recording this shipment.",
    );
  }

  const reference = `${MANUAL_SHIPMENT_PREFIX}${carrier}${
    input.trackingReference?.trim() ? ` · ${input.trackingReference.trim()}` : ""
  }`;

  // Same atomic-claim shape as createExchangeShipment's final write — only
  // a request still genuinely unshipped and still QC-passed claims it, so
  // this can't race a concurrent createExchangeShipment/
  // markExchangeShippedManually call for the same return.
  const [updated] = await db
    .update(returns)
    .set({ outboundAwb: reference, status: "exchange_shipped", resolvedAt: new Date() })
    .where(
      and(
        eq(returns.id, returnId),
        isNull(returns.outboundAwb),
        eq(returns.status, "refunded"),
      ),
    )
    .returning();

  if (!updated) {
    throw new ActionError(
      "This request's status changed while your update was in progress — refresh and try again",
    );
  }

  // Best-effort, same reasoning as createExchangeShipment: the replacement
  // has genuinely already left the building by the time an admin is
  // recording this, so a bookkeeping failure here shouldn't look like the
  // whole action failed.
  await applyStockMovement(
    [{ variantId: row.desiredVariantId, quantity: row.quantity }],
    -1,
    "sale",
    row.orderNumber,
  ).catch((err) => {
    console.error(
      `[returns] stock decrement for manual exchange shipment failed (return ${returnId}, variant ${row.desiredVariantId}):`,
      err,
    );
  });

  // For a replacement sent by Porter or in person nobody else tells the customer
  // it's on its way — Delhivery's updates only cover parcels Delhivery carries —
  // so this message is the only notice they get.
  await notifyWhatsApp({
    orderId: row.orderId,
    phone: row.phone,
    whatsappOptIn: row.whatsappOptIn,
    ...exchangeShippedMessage({
      firstName: firstNameFromAddress(row.shippingAddress),
      orderNumber: row.orderNumber,
      via: shippedViaText({
        kind: "manual",
        carrier,
        reference: input.trackingReference,
      }),
    }),
  });

  revalidatePath("/studio/returns");
  revalidatePath("/account/returns");

  await logAdminAction(admin.id, "return.ship_exchange_manual", "return", returnId, {
    carrier,
    trackingReference: input.trackingReference,
  });

  return updated;
}

/**
 * Marks a manually-shipped exchange's replacement as delivered.
 *
 * A replacement sent by Delhivery reaches "exchange_delivered" by itself — the
 * Delhivery status webhook and the 5-minute tracking sweep both move it
 * (applyExchangeShipmentStatus). One recorded by hand (markExchangeShippedManually
 * — Porter, in person) has no waybill for either to watch, so without this it
 * would sit at "exchange_shipped" forever and the customer's page would never
 * say it arrived. The admin is the only one who knows it did, so they say so.
 *
 * Deliberately limited to manual shipments: a Delhivery-booked one is closed
 * by Delhivery's own tracking, and letting an admin override that would let the
 * request disagree with what the courier reports. Sends no message — the
 * customer was told it was on its way (exchange_shipped), and an "arrived"
 * message was deliberately not built.
 */
export async function markExchangeDeliveredManually(returnId: string) {
  const admin = await requireAdmin();

  const [row] = await db
    .select({
      status: returns.status,
      type: returns.type,
      outboundAwb: returns.outboundAwb,
    })
    .from(returns)
    .where(eq(returns.id, returnId))
    .limit(1);
  if (!row) throw new ActionError("Return not found");

  if (row.type !== "exchange") {
    throw new ActionError("Only exchanges have a replacement to mark delivered");
  }
  if (row.status === "exchange_delivered") {
    throw new ActionError("This replacement is already marked delivered");
  }
  if (row.status !== "exchange_shipped") {
    throw new ActionError(
      `Cannot mark a replacement delivered while the request is "${row.status}" — it has to be shipped first`,
    );
  }
  if (!isManualShipmentRef(row.outboundAwb)) {
    throw new ActionError(
      "This replacement went out through Delhivery — its delivery is picked up from Delhivery's tracking automatically",
    );
  }

  // Same conditional-write shape as applyExchangeShipmentStatus's delivered
  // write: only a request still "exchange_shipped" and still carrying a manual
  // reference moves, so two admins clicking at once — or a stale tab — can't
  // both claim it, and a request that changed underneath is left alone.
  const [updated] = await db
    .update(returns)
    .set({ status: "exchange_delivered", resolvedAt: new Date() })
    .where(
      and(
        eq(returns.id, returnId),
        eq(returns.status, "exchange_shipped"),
        like(returns.outboundAwb, MANUAL_SHIPMENT_LIKE),
      ),
    )
    .returning({ id: returns.id });

  if (!updated) {
    throw new ActionError(
      "This request's status changed while your update was in progress — refresh and try again",
    );
  }

  revalidatePath("/studio/returns");
  revalidatePath("/account/returns");

  await logAdminAction(admin.id, "return.mark_exchange_delivered", "return", returnId, {
    outboundAwb: row.outboundAwb,
  });

  return updated;
}
