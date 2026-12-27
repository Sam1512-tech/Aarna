import { sql } from "drizzle-orm";
import type { SizeChart } from "../size-chart";
import {
  type AnyPgColumn,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const productStatus = pgEnum("product_status", [
  "draft",
  "active",
  "archived",
]);

export const orderPaymentStatus = pgEnum("order_payment_status", [
  "pending",
  "paid",
  "failed",
  "refunded",
  "partially_refunded",
  // COD only — order placed, cash not yet collected by the courier. Never
  // produced by markOrderPaid (unreachable for COD: that function is only
  // ever invoked via getOrderByRazorpayId, and a COD order never gets a
  // razorpayOrderId), never touched by releaseExpiredCheckoutHolds /
  // releaseOrderHold / deleteStaleUnpaidOrders (all keyed on
  // "pending"/"failed"), and invisible to getOrderStats's revenue calc
  // until it becomes "paid": on confirmed delivery (applyDelhiveryStatus), or
  // when an admin marks the cash as collected, which can be before delivery.
  "cod_pending",
]);

// Stable for an order's whole life — paymentStatus alone can't say *how* an
// order reached "paid" (Razorpay capture vs. cash at the door), and both
// the refund path and Delhivery's payment_mode need that distinction.
export const orderPaymentMethod = pgEnum("order_payment_method", [
  "prepaid",
  "cod",
]);

export const orderFulfillmentStatus = pgEnum("order_fulfillment_status", [
  "pending",
  "processing",
  "shipped",
  "out_for_delivery",
  "delivered",
  "cancelled",
  "returned",
]);

export const returnStatus = pgEnum("return_status", [
  "requested",
  "approved",
  "rejected",
  "picked",
  "in_transit_to_seller",
  "received",
  "qc_failed",
  "refunded",
  "exchange_shipped",
  "exchange_delivered",
  // COD returns only — QC passed with a nonzero refund owed, but there's no
  // Razorpay payment to refund against, so it parks here awaiting an
  // admin's manual "record COD refund sent" confirmation (recordCodRefundSent).
  // Never reached by exchanges (their refund is always 0) or prepaid
  // returns (they go straight to "refunded" via a real Razorpay refund).
  "refund_pending",
]);

// Split "return vs exchange" onto a dedicated column so it doesn't have to be
// inferred from reason-text prefixes anymore.
export const returnType = pgEnum("return_type", ["return", "exchange"]);

// Set at status='received' when admin inspects the returned/exchanged piece.
// A "fail" can still carry a partial refund — qcOutcome and refundAmount are
// independent columns, not mutually exclusive with a completed refund.
export const returnQcOutcome = pgEnum("return_qc_outcome", ["pass", "fail"]);

export const reviewStatus = pgEnum("review_status", [
  "pending",
  "approved",
  "rejected",
]);

export const couponType = pgEnum("coupon_type", ["flat", "percent"]);

export const adminRole = pgEnum("admin_role", ["owner", "manager", "staff"]);

export const movementReason = pgEnum("movement_reason", [
  "purchase",
  "sale",
  "return",
  "adjustment",
  "manual",
]);

export const messageChannel = pgEnum("message_channel", ["email", "whatsapp"]);
export const messageStatus = pgEnum("message_status", [
  "queued",
  "sent",
  "delivered",
  "read",
  "failed",
]);

export const categories = pgTable("categories", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  slug: varchar("slug", { length: 140 }).notNull().unique(),
  parentId: uuid("parent_id").references((): AnyPgColumn => categories.id),
  sortOrder: integer("sort_order").default(0).notNull(),
  // Homepage "wardrobe paths" tile image. Nullable — categories without one
  // fall back to the existing cloth-window placeholder gradient.
  imageUrl: text("image_url"),
  imageMobileUrl: text("image_mobile_url"),
  // false = staged, not shown anywhere on the storefront (nav, footer,
  // homepage, shop filters, /shop/<slug>, sitemap). The DB default is true so
  // every category that existed before this column keeps showing; the admin's
  // create action is what defaults a NEW category to false.
  isActive: boolean("is_active").default(true).notNull(),
  // This category's own size chart (see lib/size-chart.ts). Null = products in
  // the category use the built-in default size guide. Deliberately left out of
  // the public category lists (`Category` type / getCategories) — it only
  // belongs on a product page and in the admin editor, not in every page's
  // payload.
  sizeChart: jsonb("size_chart").$type<SizeChart>(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const banners = pgTable("banners", {
  id: uuid("id").defaultRandom().primaryKey(),
  title: varchar("title", { length: 200 }),
  subtitle: varchar("subtitle", { length: 300 }),
  imageUrl: text("image_url").notNull(),
  mobileImageUrl: text("mobile_image_url"),
  ctaLabel: varchar("cta_label", { length: 60 }),
  ctaHref: varchar("cta_href", { length: 300 }),
  isActive: boolean("is_active").default(true).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  startsAt: timestamp("starts_at", { withTimezone: true }),
  endsAt: timestamp("ends_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const homepageVideoPosition = pgEnum("homepage_video_position", [
  "left",
  "right",
]);

// The "made to live in" homepage section — always exactly two fixed video
// slots (left/right), unlike `banners` which is an arbitrary-length rotating
// carousel. Kept as its own small table rather than shoehorned into banners
// so the fixed two-up layout has a purpose-built shape (position is unique,
// so there are only ever at most 2 rows).
export const homepageVideoSlots = pgTable("homepage_video_slots", {
  id: uuid("id").defaultRandom().primaryKey(),
  position: homepageVideoPosition("position").notNull().unique(),
  videoUrl: text("video_url"),
  title: varchar("title", { length: 200 }),
  subtitle: varchar("subtitle", { length: 300 }),
  ctaLabel: varchar("cta_label", { length: 60 }),
  ctaHref: varchar("cta_href", { length: 300 }),
  isActive: boolean("is_active").default(true).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const collections = pgTable("collections", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: varchar("name", { length: 140 }).notNull(),
  slug: varchar("slug", { length: 160 }).notNull().unique(),
  description: text("description"),
  heroImageUrl: text("hero_image_url"),
  isActive: boolean("is_active").default(true).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  // Admin-picked "show this on the homepage" flag. At most one collection
  // can have this set — enforced by a partial unique index (see
  // scripts/apply-p1-unblockers-schema.ts), not a DB-level constraint
  // Drizzle can express declaratively.
  isHomepageFeature: boolean("is_homepage_feature").default(false).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const products = pgTable(
  "products",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    title: varchar("title", { length: 200 }).notNull(),
    slug: varchar("slug", { length: 220 }).notNull().unique(),
    // Short human code (e.g. "DR001") derived from category + a per-category
    // sequence, generated once at creation. Nullable so pre-existing rows
    // don't need a backfill; createVariant() backfills it lazily on first use.
    styleCode: varchar("style_code", { length: 20 }).unique(),
    description: text("description"),
    fabric: varchar("fabric", { length: 120 }),
    washCare: text("wash_care"),
    basePrice: integer("base_price").notNull(),
    mrp: integer("mrp"),
    status: productStatus("status").default("draft").notNull(),
    categoryId: uuid("category_id").references(() => categories.id),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    // Every /shop/[category] page load filters on this.
    categoryIdx: index("product_category_id_idx").on(t.categoryId),
  }),
);

export const productVariants = pgTable(
  "product_variants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    size: varchar("size", { length: 20 }),
    color: varchar("color", { length: 60 }),
    sku: varchar("sku", { length: 80 }).notNull().unique(),
    price: integer("price").notNull(),
    stock: integer("stock").default(0).notNull(),
    weightGrams: integer("weight_grams"),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    // NULLS NOT DISTINCT — a plain unique index treats every NULL color as
    // distinct, so two variants of the same size with no color set would
    // otherwise silently coexist, splitting one size's stock across two SKUs.
    productSizeColor: unique("variant_product_size_color_idx")
      .on(t.productId, t.size, t.color)
      .nullsNotDistinct(),
  }),
);

export const productImages = pgTable(
  "product_images",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    variantColor: varchar("variant_color", { length: 60 }),
    url: text("url").notNull(),
    altText: varchar("alt_text", { length: 220 }),
    sortOrder: integer("sort_order").default(0).notNull(),
  },
  (t) => ({
    // Every PDP load fetches a product's gallery by productId.
    productIdx: index("product_image_product_id_idx").on(t.productId),
  }),
);

export const collectionProducts = pgTable(
  "collection_products",
  {
    collectionId: uuid("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").default(0).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.collectionId, t.productId] }),
  }),
);

export const customers = pgTable("customers", {
  id: uuid("id").primaryKey(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  phone: varchar("phone", { length: 20 }),
  fullName: varchar("full_name", { length: 160 }),
  emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
  // "Send order updates over WhatsApp" — decides every message; on unless the
  // customer turns it off (profile or checkout). See lib/db/queries/whatsapp-preference.ts.
  whatsappOptIn: boolean("whatsapp_opt_in").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const addresses = pgTable(
  "addresses",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    fullName: varchar("full_name", { length: 160 }).notNull(),
    phone: varchar("phone", { length: 20 }).notNull(),
    line1: varchar("line1", { length: 200 }).notNull(),
    line2: varchar("line2", { length: 200 }),
    city: varchar("city", { length: 100 }).notNull(),
    state: varchar("state", { length: 100 }).notNull(),
    pincode: varchar("pincode", { length: 10 }).notNull(),
    isDefault: boolean("is_default").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    // Every account-address read/write filters by customerId.
    customerIdx: index("address_customer_id_idx").on(t.customerId),
  }),
);

export const carts = pgTable(
  "carts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    customerId: uuid("customer_id").references(() => customers.id, {
      onDelete: "cascade",
    }),
    guestToken: varchar("guest_token", { length: 64 }).unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    // Partial — guest carts have a null customerId and are deliberately not
    // covered (only guestToken's own unique constraint applies there). This
    // caps a signed-in customer at one cart row, closing a race where two
    // concurrent first-time cart operations (two tabs, phone+laptop) could
    // both find no existing cart and both insert one. See
    // resolveOrCreateCartId in lib/actions/cart.ts for the paired
    // ON CONFLICT DO NOTHING + re-select.
    customerUnique: uniqueIndex("cart_customer_id_idx")
      .on(t.customerId)
      .where(sql`${t.customerId} IS NOT NULL`),
  }),
);

export const cartItems = pgTable(
  "cart_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    cartId: uuid("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "restrict" }),
    quantity: integer("quantity").notNull(),
    addedAt: timestamp("added_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    cartVariant: uniqueIndex("cart_item_cart_variant_idx").on(
      t.cartId,
      t.variantId,
    ),
  }),
);

export const coupons = pgTable("coupons", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: varchar("code", { length: 40 }).notNull().unique(),
  type: couponType("type").notNull(),
  value: integer("value").notNull(),
  minOrderAmount: integer("min_order_amount").default(0).notNull(),
  usageLimit: integer("usage_limit"),
  perCustomerLimit: integer("per_customer_limit").default(1).notNull(),
  usedCount: integer("used_count").default(0).notNull(),
  // Nullable — a coupon with no start date is valid immediately (matching
  // expiresAt's existing "null = no end date" convention). Added via
  // scripts/apply-coupon-starts-at-column.ts, not db:push (see the
  // "db:push is not safe to run blindly" gotcha in CLAUDE.md).
  startsAt: timestamp("starts_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderNumber: varchar("order_number", { length: 30 }).notNull().unique(),
    customerId: uuid("customer_id").references(() => customers.id),
    email: varchar("email", { length: 255 }).notNull(),
    phone: varchar("phone", { length: 20 }).notNull(),
    whatsappOptIn: boolean("whatsapp_opt_in").default(false).notNull(),
    shippingAddress: jsonb("shipping_address").notNull(),
    billingAddress: jsonb("billing_address"),
    subtotal: integer("subtotal").notNull(),
    discount: integer("discount").default(0).notNull(),
    shippingFee: integer("shipping_fee").default(0).notNull(),
    // Paise, non-taxable (same treatment as shippingFee) — flat convenience
    // fee applied only when paymentMethod is "cod". 0 for prepaid orders.
    codFee: integer("cod_fee").default(0).notNull(),
    total: integer("total").notNull(),
    couponCode: varchar("coupon_code", { length: 40 }),
    // Stable for the order's whole life, set once at checkout. Existing rows
    // backfill to "prepaid" for free via the default.
    paymentMethod: orderPaymentMethod("payment_method")
      .default("prepaid")
      .notNull(),
    // Buyer's GSTIN, optional — only business customers who want it on the tax
    // invoice provide one. Format-validated at checkout (lib/gst.ts).
    gstNumber: varchar("gst_number", { length: 15 }),
    paymentStatus: orderPaymentStatus("payment_status")
      .default("pending")
      .notNull(),
    fulfillmentStatus: orderFulfillmentStatus("fulfillment_status")
      .default("pending")
      .notNull(),
    // True only for orders whose stock was actually decremented at checkout
    // (initCheckout's atomic reservation). Defaults false so every order that
    // predates this column — created back when checkout only checked stock
    // without reserving it — is correctly never touched by the stock-restore
    // path in releaseExpiredCheckoutHolds / releaseOrderHold. Without
    // this, restoring stock for a pre-existing pending order would "give back"
    // a unit that was never actually taken, silently inflating that variant's
    // real stock count.
    stockReserved: boolean("stock_reserved").default(false).notNull(),
    invoiceNumber: varchar("invoice_number", { length: 30 }).unique(),
    razorpayOrderId: varchar("razorpay_order_id", { length: 60 }).unique(),
    razorpayPaymentId: varchar("razorpay_payment_id", { length: 60 }),
    awbNumber: varchar("awb_number", { length: 60 }),
    delhiveryOrderId: varchar("delhivery_order_id", { length: 60 }),
    notes: text("notes"),
    placedAt: timestamp("placed_at", { withTimezone: true }),
    // Set once, when fulfillmentStatus transitions to "delivered" (Delhivery
    // webhook or admin manual override) — the real source of truth for the
    // return window, replacing the old `updatedAt` proxy (any order edit bumps
    // updatedAt, not just delivery, so it could silently stretch or shrink the
    // customer's return window).
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    // Customer's own order-history page — every order belongs to a
    // customer now that guest checkout is gone (customerId is nullable in
    // the type only for legacy pre-#116 rows).
    customerCreatedIdx: index("order_customer_created_idx").on(
      t.customerId,
      t.createdAt.desc(),
    ),
  }),
);

export const orderItems = pgTable(
  "order_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id),
    productTitleSnapshot: varchar("product_title_snapshot", { length: 220 })
      .notNull(),
    variantLabelSnapshot: varchar("variant_label_snapshot", { length: 120 }),
    skuSnapshot: varchar("sku_snapshot", { length: 80 }).notNull(),
    unitPriceSnapshot: integer("unit_price_snapshot").notNull(),
    quantity: integer("quantity").notNull(),
    lineTotal: integer("line_total").notNull(),
  },
  (t) => ({
    // Order detail, invoice generation, and the GST report's per-line query
    // all fetch order_items by orderId — Postgres doesn't auto-index a FK
    // on the referencing side.
    orderIdx: index("order_item_order_id_idx").on(t.orderId),
  }),
);

// One row per processed refund event — either a real Razorpay refund
// (`refund.processed` webhook) or a manually-sent COD UPI refund
// (recordCodRefundSent, lib/actions/admin/returns.ts). razorpayRefundId is
// unique when present but nullable — a COD refund has no Razorpay refund to
// key off. recordRefund (lib/db/queries/orders.ts) uses this table for two
// things at once, and recordCodRefundSent's own insert exists for the same
// two reasons:
//   1. Idempotency for the Razorpay path — Razorpay documents at-least-once
//      webhook delivery, so a redelivered event for the exact same refund
//      hits the unique constraint (INSERT ... ON CONFLICT DO NOTHING) and is
//      recognized as a duplicate instead of re-triggering the customer
//      email. A COD refund's idempotency comes from a different guard
//      instead — recordCodRefundSent's own refund_pending -> refunded
//      transition, which can only succeed once per return (see that
//      function's own comment) — so its insert here doesn't need a
//      razorpayRefundId to dedupe against.
//   2. Cumulative refund total — an order can be refunded across multiple
//      separate partial refunds (one per returned item, the normal shape
//      now that returns are processed per item, regardless of payment
//      method). Summing amountPaise across every event for an order is what
//      lets both recordRefund and recordCodRefundSent correctly flip
//      paymentStatus to "refunded" once the running total actually covers
//      the order total, instead of comparing a single event's amount — and
//      what lets getOrderStats's revenue calc correctly net out a COD
//      order's refunded amount, not just a prepaid one's.
export const orderRefundEvents = pgTable(
  "order_refund_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    razorpayRefundId: varchar("razorpay_refund_id", { length: 60 }),
    amountPaise: integer("amount_paise").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    orderIdx: index("order_refund_events_order_idx").on(t.orderId),
    // Partial — a manually-sent COD refund event legitimately has no
    // razorpayRefundId; Postgres treats multiple NULLs as distinct by
    // default, so this only enforces uniqueness among the rows that
    // actually carry a value. Same pattern as creditNotes' own
    // razorpayRefundIdUnique above.
    razorpayRefundIdUnique: uniqueIndex("order_refund_event_razorpay_refund_id_idx")
      .on(t.razorpayRefundId)
      .where(sql`${t.razorpayRefundId} IS NOT NULL`),
  }),
);

// One row per refund event that actually reduces GST liability — the proper
// accounting document for a post-invoice sales return under Section 34 of
// the CGST Act. Deliberately 1:1 with orderRefundEvents (same
// razorpayRefundId, unique), not with `returns`: a real refund can happen
// without a matching return row (a manual Razorpay-dashboard refund, e.g.
// AARNA-001067/AARNA-001138 — see CLAUDE.md), and this table's whole purpose
// is to make sure GST reporting still catches those, not just the ones that
// went through /studio/returns.
export const creditNotes = pgTable(
  "credit_notes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    // Null when the refund wasn't tied to a specific return row (see above)
    // — set null on delete, not cascade: the credit note is the permanent
    // tax record and must survive even if the return row it originated from
    // is later removed.
    returnId: uuid("return_id").references(() => returns.id, {
      onDelete: "set null",
    }),
    // Nullable — a manually-refunded COD credit note (no gateway payment to
    // refund, see recordCodRefundSent in lib/actions/admin/returns.ts) has
    // no real Razorpay refund to link. Uniqueness enforced by the partial
    // index below instead of a plain constraint, matching the exact pattern
    // returns.razorpayRefundIdUnique already uses.
    razorpayRefundId: varchar("razorpay_refund_id", { length: 60 }),
    creditNoteNumber: varchar("credit_note_number", { length: 30 })
      .notNull()
      .unique(),
    refundedAmount: integer("refunded_amount").notNull(), // paise, GST-inclusive
    taxableValue: integer("taxable_value").notNull(), // paise
    cgst: integer("cgst").notNull().default(0),
    sgst: integer("sgst").notNull().default(0),
    igst: integer("igst").notNull().default(0),
    // Same shape as calculateOrderGst's rateBreakdown (lib/invoice/generate.ts)
    // — an order mixing 5%/18% items can have a refund spanning both slabs.
    rateBreakdown: jsonb("rate_breakdown")
      .$type<
        { ratePercent: number; taxableAmount: number; cgst: number; sgst: number; igst: number }[]
      >()
      .notNull(),
    // True when this credit note's GST breakdown is a proportional estimate
    // across the whole order rather than attributed to the exact item
    // refunded — happens only when the refund has no matching return row to
    // resolve the specific order_item from. Surfaced in the admin report so
    // an accountant knows which credit notes to double-check by hand.
    needsReview: boolean("needs_review").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    orderIdx: index("credit_note_order_idx").on(t.orderId),
    // Partial — most credit notes have a real razorpayRefundId, but a
    // manually-refunded COD one legitimately has none; Postgres treats
    // multiple NULLs as distinct by default, so this only enforces
    // uniqueness among the rows that actually carry a value.
    razorpayRefundIdUnique: uniqueIndex("credit_note_razorpay_refund_id_idx")
      .on(t.razorpayRefundId)
      .where(sql`${t.razorpayRefundId} IS NOT NULL`),
  }),
);

export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    rating: integer("rating").notNull(),
    body: text("body"),
    status: reviewStatus("status").default("pending").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    // One review per customer per product — submitReview() upserts on this
    // (see lib/actions/reviews.ts) instead of a check-then-insert, so a
    // double-click/flaky retry can't create two rows and double-count in
    // the average rating.
    productCustomerUnique: uniqueIndex("review_product_customer_idx").on(
      t.productId,
      t.customerId,
    ),
    // getApprovedReviews(productId) runs on every PDP load, unauthenticated.
    productStatusIdx: index("review_product_status_idx").on(
      t.productId,
      t.status,
    ),
  }),
);

export const wishlists = pgTable(
  "wishlists",
  {
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    addedAt: timestamp("added_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.customerId, t.variantId] }),
  }),
);

export const returns = pgTable(
  "returns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderItemId: uuid("order_item_id")
      .notNull()
      .references(() => orderItems.id, { onDelete: "cascade" }),
    reason: varchar("reason", { length: 200 }).notNull(),
    reasonCategory: varchar("reason_category", { length: 60 }),
    status: returnStatus("status").default("requested").notNull(),
    // "return" | "exchange" — replaces the old convention of prefixing `reason`
    // with "Exchange requested." to fake a type (see lib/exchange.ts history).
    type: returnType("type").default("return").notNull(),
    // Exchange target — which variant the customer wants instead. Null for
    // plain returns, and null for exchanges until the customer picks one via
    // ExchangeVariantChooser (PR 2). set null on delete: losing the specific
    // variant shouldn't block resolving an otherwise-valid request.
    desiredVariantId: uuid("desired_variant_id").references(
      () => productVariants.id,
      { onDelete: "set null" },
    ),
    // Customer-submitted evidence photos (damage, wrong item, etc.) — Cloudinary
    // URLs, 0-3 per request. See components/storefront/return-photo-uploader.tsx.
    photos: jsonb("photos").$type<string[]>().default(sql`'[]'::jsonb`).notNull(),
    refundAmount: integer("refund_amount"),
    razorpayRefundId: varchar("razorpay_refund_id", { length: 60 }),
    // Reverse pickup AWB (studio ← customer) — pre-existing column, covers what
    // would otherwise be a duplicate "reverseAwb".
    delhiveryReversePickupId: varchar("delhivery_reverse_pickup_id", {
      length: 60,
    }),
    // Outbound swap shipment AWB (exchange only) — distinct from
    // delhiveryReversePickupId, which tracks the *original* piece coming back.
    outboundAwb: varchar("outbound_awb", { length: 60 }),
    // Structured reason code from ReturnRejectPicker's REJECT_REASONS (e.g.
    // "window_expired") — a plain varchar like reasonCategory above, not a DB
    // enum, so the admin-facing reason list can grow without a migration.
    rejectionReason: varchar("rejection_reason", { length: 60 }),
    // Free-text note visible to the customer — populated from either the
    // reject picker's "other" note or the QC panel's fail note (the two are
    // mutually exclusive: a rejected request never reaches QC, and vice versa).
    adminNote: text("admin_note"),
    qcOutcome: returnQcOutcome("qc_outcome"),
    // Customer-supplied, collected at return-request time only for a COD
    // order's return (never exchanges — nothing to refund there). Not
    // required server-side; an admin can follow up separately if missing.
    refundUpiId: varchar("refund_upi_id", { length: 60 }),
    // Admin's optional UTR/reference note when confirming a manual COD
    // refund was actually sent (recordCodRefundSent). Deliberately separate
    // from adminNote, which is customer-visible — this one is internal
    // bookkeeping only.
    codRefundReference: varchar("cod_refund_reference", { length: 120 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => ({
    // One return request per order item — requestReturn() (lib/actions/
    // account.ts) does a check-then-insert; without this, two near-
    // simultaneous requests for the same item could both pass the check and
    // insert two independently-refundable rows. Plain (non-partial): both
    // requestReturn() and getReturnableItems() already treat ANY existing
    // return row — regardless of status — as blocking a new request, so
    // there's no "rejected returns can be re-requested" case to carve out.
    orderItemUnique: uniqueIndex("return_order_item_idx").on(t.orderItemId),
    // Partial — most returns never reach a refund, so razorpayRefundId is
    // null far more often than not; only rows that DO have one need to stay
    // unique. Backs recordRefund's credit-note "precise match" query
    // (lib/db/queries/orders.ts), which looks up a return by this column —
    // without a DB-level guarantee, that lookup's uniqueness only held by
    // convention (markReturnQc always producing a fresh Razorpay refund id).
    razorpayRefundIdUnique: uniqueIndex("return_razorpay_refund_id_idx")
      .on(t.razorpayRefundId)
      .where(sql`${t.razorpayRefundId} IS NOT NULL`),
  }),
);

export const inventoryMovements = pgTable("inventory_movements", {
  id: serial("id").primaryKey(),
  variantId: uuid("variant_id")
    .notNull()
    .references(() => productVariants.id, { onDelete: "cascade" }),
  delta: integer("delta").notNull(),
  reason: movementReason("reason").notNull(),
  referenceId: varchar("reference_id", { length: 80 }),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const admins = pgTable("admins", {
  id: uuid("id").primaryKey(),
  email: varchar("email", { length: 255 }).notNull().unique(),
  fullName: varchar("full_name", { length: 160 }),
  role: adminRole("role").default("staff").notNull(),
  totpSecret: text("totp_secret"),
  totpEnabled: boolean("totp_enabled").default(false).notNull(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * Records every meaningful admin write (create/update/delete/status-change)
 * for accountability — "who changed what" once there's more than one admin,
 * or for dispute resolution. Logged from lib/audit/log-admin-action.ts,
 * called at the end of each mutating action after it succeeds (never
 * blocks the actual action if logging itself fails — see that file).
 */
export const adminAuditLog = pgTable("admin_audit_log", {
  id: uuid("id").defaultRandom().primaryKey(),
  adminId: uuid("admin_id")
    .notNull()
    .references(() => admins.id),
  // e.g. "product.create", "order.fulfillment_status_update"
  action: varchar("action", { length: 80 }).notNull(),
  entityType: varchar("entity_type", { length: 60 }).notNull(),
  entityId: varchar("entity_id", { length: 120 }),
  // Free-form context: previous/new values for an update, the deleted
  // row's identifying fields for a delete, etc. — whatever's useful to
  // reconstruct what happened without needing the entity to still exist.
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const messageLog = pgTable("message_log", {
  id: serial("id").primaryKey(),
  channel: messageChannel("channel").notNull(),
  toAddress: varchar("to_address", { length: 255 }).notNull(),
  templateKey: varchar("template_key", { length: 80 }).notNull(),
  status: messageStatus("status").default("queued").notNull(),
  providerMessageId: varchar("provider_message_id", { length: 120 }),
  payload: jsonb("payload"),
  errorMessage: text("error_message"),
  orderId: uuid("order_id").references(() => orders.id),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * Backs the Postgres-based rate limiter (lib/security/rate-limit.ts). Fixed-
 * window counting: one row per (rateKey, windowStart) — checking a key
 * upserts+increments its current window's row. Using Postgres instead of an
 * in-memory counter is deliberate: Vercel functions are ephemeral and scale
 * across many instances, so an in-memory Map wouldn't coordinate attempts
 * across them (each cold start / instance would get its own counter,
 * effectively multiplying the real limit by however many instances handle
 * a burst). This table is the single shared source of truth instead.
 */
export const rateLimitAttempts = pgTable(
  "rate_limit_attempts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    rateKey: varchar("rate_key", { length: 200 }).notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer("count").default(1).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    keyWindow: uniqueIndex("rate_limit_key_window_idx").on(t.rateKey, t.windowStart),
  }),
);

/**
 * A mobile number a customer has PROVED they hold (by typing the SMS code while
 * signed in). Lets someone who has never placed an order sign in with their
 * number. Deliberately its own table, not a column on `customers`: no existing
 * query reads it, so adding it can't disturb any live page, and `customers.phone`
 * stays what it always was — a number the customer typed in, unchecked.
 *
 * `phone` is UNIQUE (a number can verify for only one account) and
 * `customer_id` is the primary key (one number per account — simple to explain,
 * and a change is just "verify a new one"). Rows vanish with the customer.
 */
export const customerVerifiedPhones = pgTable("customer_verified_phones", {
  customerId: uuid("customer_id")
    .primaryKey()
    .references(() => customers.id, { onDelete: "cascade" }),
  phone: varchar("phone", { length: 10 }).notNull().unique(),
  verifiedAt: timestamp("verified_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * One-time codes for mobile-number (SMS OTP) login — see lib/actions/phone-auth.ts.
 *
 * Only a keyed HMAC of the code is stored (never the code itself), tied to the
 * row's id + the number. A code is valid until `expires_at`, until
 * `attempts` reaches the cap, or until `consumed_at` is set — whichever comes
 * first — and requesting a new code retires the older ones for that number.
 * Rows are throwaway; the daily cron deletes anything old.
 *
 * `phone` is the bare 10-digit Indian mobile number (no +91).
 */
export const phoneLoginCodes = pgTable(
  "phone_login_codes",
  {
    id: uuid("id").primaryKey(),
    phone: varchar("phone", { length: 10 }).notNull(),
    codeHash: varchar("code_hash", { length: 64 }).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    phoneCreated: index("phone_login_codes_phone_created_idx").on(t.phone, t.createdAt),
  }),
);

export const updatedAtTrigger = sql`
  CREATE OR REPLACE FUNCTION set_updated_at()
  RETURNS TRIGGER AS $$
  BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`;
