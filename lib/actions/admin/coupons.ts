"use server";

import { and, desc, eq, ilike, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/lib/db";
import { requireAdmin } from "@/lib/actions/auth";
import { ActionError } from "@/lib/action-error";
import { logAdminAction } from "@/lib/audit/log-admin-action";
import { couponEnd, couponStart } from "@/lib/coupons/dates";
import { PERCENT_ERROR } from "@/lib/coupons/value";
import { istDay, istDayStart } from "@/lib/ist";

const { coupons, orders } = schema;

export type Coupon = typeof coupons.$inferSelect;

type CouponType = "flat" | "percent";

const CODE_PATTERN = /^[A-Z0-9_-]+$/;

function normalizeCode(input: string): string {
  return input.trim().toUpperCase();
}

function validateCode(input: string): string {
  const normalized = normalizeCode(input);
  if (!normalized) throw new ActionError("Coupon code is required");
  if (normalized.length > 40) throw new ActionError("Coupon code is too long (max 40 chars)");
  if (!CODE_PATTERN.test(normalized)) {
    throw new ActionError("Coupon code can only contain letters, numbers, _ and -");
  }
  return normalized;
}

function validateValue(type: CouponType, value: number): number {
  if (type === "percent" && (!Number.isInteger(value) || value < 1 || value > 100)) {
    throw new ActionError(PERCENT_ERROR);
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new ActionError("Coupon amount must be more than ₹0");
  }
  // For "flat", value is in paise — no upper bound enforced server-side
  return value;
}

/**
 * Validates a coupon's effective start/expiry pair — the actual UI date
 * pickers constrain their `min` to today, but that's a client-side nicety
 * only; a direct call to createCoupon/updateCoupon (bypassing the form
 * entirely) must be independently guarded here.
 *
 * `previousStartsAt` is the coupon's currently-stored start date (undefined
 * when creating). An update that leaves startsAt exactly as it already was
 * — including a coupon whose start date is already in the past because
 * it's already active — is never rejected for "being in the past"; only a
 * genuinely NEW/changed start date is held to the no-past-dates rule. This
 * is deliberate, per the feature spec: editing a live coupon shouldn't be
 * blocked by its own already-set start date, but setting a fresh past date
 * should be.
 *
 * Dates are compared through couponStart/couponEnd, so re-saving a coupon with
 * an older day-only date counts as unchanged, and a coupon may start and end
 * on the same day.
 */
function validateDateRange(
  startsAt: Date | null | undefined,
  expiresAt: Date | null | undefined,
  previousStartsAt?: Date | null,
): void {
  const start = couponStart(startsAt);
  const end = couponEnd(expiresAt);
  const changed = start?.getTime() !== couponStart(previousStartsAt)?.getTime();
  if (start && changed && start < istDayStart(istDay(new Date()))) {
    throw new ActionError("Start date can't be in the past");
  }
  if (start && end && end < start) {
    throw new ActionError("Expiry date must be on or after the start date");
  }
}

/** couponEnd() in SQL, for the "expired only" filter. Keep the two in step. */
const effectiveExpiry = sql`CASE
  WHEN (${coupons.expiresAt} AT TIME ZONE 'UTC')::time = '00:00'
  THEN ${coupons.expiresAt} + interval '18 hours 29 minutes 59.999 seconds'
  ELSE ${coupons.expiresAt}
END`;

/** True when a placed or half-finished order carries this code. */
async function isCodeOnAnyOrder(code: string): Promise<boolean> {
  const [row] = await db
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.couponCode, code))
    .limit(1);
  return Boolean(row);
}

// ── Read ─────────────────────────────────────────────────────────────────────

export interface AdminCouponFilters {
  search?: string;
  onlyActive?: boolean;
  onlyExpired?: boolean;
  page?: number;
  pageSize?: number;
}

export async function getAdminCoupons(filters: AdminCouponFilters = {}) {
  await requireAdmin();

  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.max(1, Math.min(100, filters.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const conditions = [];
  if (filters.search?.trim()) {
    conditions.push(ilike(coupons.code, `%${filters.search.trim().toUpperCase()}%`));
  }
  if (filters.onlyActive) conditions.push(eq(coupons.isActive, true));
  if (filters.onlyExpired) {
    conditions.push(sql`${coupons.expiresAt} IS NOT NULL AND ${effectiveExpiry} < now()`);
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [items, totalRows] = await Promise.all([
    db
      .select()
      .from(coupons)
      .where(whereClause)
      .orderBy(desc(coupons.createdAt))
      .limit(pageSize)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(coupons)
      .where(whereClause),
  ]);

  return { items, total: totalRows[0]?.count ?? 0, page, pageSize };
}

export async function getAdminCouponDetail(id: string) {
  await requireAdmin();
  const rows = await db.select().from(coupons).where(eq(coupons.id, id)).limit(1);
  return rows[0] ?? null;
}

// ── Mutate ───────────────────────────────────────────────────────────────────

export interface CreateCouponInput {
  code: string;
  type: CouponType;
  /** For "flat": amount in paise. For "percent": 1-100. */
  value: number;
  minOrderAmount?: number;
  usageLimit?: number | null;
  perCustomerLimit?: number;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  isActive?: boolean;
}

export async function createCoupon(input: CreateCouponInput) {
  const admin = await requireAdmin();

  const code = validateCode(input.code);
  const value = validateValue(input.type, input.value);

  const minOrder = input.minOrderAmount ?? 0;
  if (!Number.isInteger(minOrder) || minOrder < 0) {
    throw new ActionError("Minimum order amount must be a non-negative integer");
  }

  if (input.usageLimit !== undefined && input.usageLimit !== null) {
    if (!Number.isInteger(input.usageLimit) || input.usageLimit <= 0) {
      throw new ActionError("Usage limit must be a positive integer or null");
    }
  }

  const perCustomer = input.perCustomerLimit ?? 1;
  if (!Number.isInteger(perCustomer) || perCustomer < 1) {
    throw new ActionError("Per-customer limit must be at least 1");
  }

  const end = couponEnd(input.expiresAt);
  if (end && end.getTime() <= Date.now()) {
    throw new ActionError("Expiry date can't be in the past");
  }
  validateDateRange(input.startsAt, input.expiresAt);

  // Code uniqueness
  const existing = await db
    .select({ id: coupons.id })
    .from(coupons)
    .where(eq(coupons.code, code))
    .limit(1);
  if (existing[0]) throw new ActionError(`Coupon "${code}" already exists`);

  const [created] = await db
    .insert(coupons)
    .values({
      code,
      type: input.type,
      value,
      minOrderAmount: minOrder,
      usageLimit: input.usageLimit ?? null,
      perCustomerLimit: perCustomer,
      startsAt: input.startsAt ?? null,
      expiresAt: input.expiresAt ?? null,
      isActive: input.isActive ?? true,
    })
    .returning();

  await logAdminAction(admin.id, "coupon.create", "coupon", created.id, { code: created.code });

  revalidatePath("/studio/coupons");
  return created;
}

export interface UpdateCouponInput {
  code?: string;
  type?: CouponType;
  value?: number;
  minOrderAmount?: number;
  usageLimit?: number | null;
  perCustomerLimit?: number;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  isActive?: boolean;
}

export async function updateCoupon(id: string, input: UpdateCouponInput) {
  const admin = await requireAdmin();

  const existing = await db
    .select()
    .from(coupons)
    .where(eq(coupons.id, id))
    .limit(1);
  if (!existing[0]) throw new ActionError("Coupon not found");

  const patch: Partial<typeof coupons.$inferInsert> = {};

  if (input.code !== undefined) {
    const newCode = validateCode(input.code);
    if (newCode !== existing[0].code) {
      // Orders keep the code as text, and the per-customer limit counts them by
      // that text. Renaming a used code would let the same people use it again.
      if (existing[0].usedCount > 0 || (await isCodeOnAnyOrder(existing[0].code))) {
        throw new ActionError(
          `"${existing[0].code}" is already on an order, so its code can't change. Switch it off and create a new coupon instead.`,
        );
      }
      const collision = await db
        .select({ id: coupons.id })
        .from(coupons)
        .where(eq(coupons.code, newCode))
        .limit(1);
      if (collision[0]) throw new ActionError(`Coupon "${newCode}" already exists`);
    }
    patch.code = newCode;
  }

  // Re-validate value against the effective type (new or existing)
  const effectiveType = input.type ?? existing[0].type;
  if (input.type !== undefined) patch.type = input.type;
  if (input.value !== undefined) {
    patch.value = validateValue(effectiveType, input.value);
  } else if (input.type !== undefined && existing[0].type !== input.type) {
    // Type changed but value didn't — re-validate existing value against new type
    validateValue(input.type, existing[0].value);
  }

  if (input.minOrderAmount !== undefined) {
    if (!Number.isInteger(input.minOrderAmount) || input.minOrderAmount < 0) {
      throw new ActionError("Minimum order amount must be a non-negative integer");
    }
    patch.minOrderAmount = input.minOrderAmount;
  }

  if (input.usageLimit !== undefined) {
    if (input.usageLimit !== null) {
      if (!Number.isInteger(input.usageLimit) || input.usageLimit <= 0) {
        throw new ActionError("Usage limit must be a positive integer or null");
      }
      if (input.usageLimit < existing[0].usedCount) {
        throw new ActionError(
          `Usage limit (${input.usageLimit}) cannot be lower than already-used count (${existing[0].usedCount})`,
        );
      }
    }
    patch.usageLimit = input.usageLimit;
  }

  if (input.perCustomerLimit !== undefined) {
    if (!Number.isInteger(input.perCustomerLimit) || input.perCustomerLimit < 1) {
      throw new ActionError("Per-customer limit must be at least 1");
    }
    patch.perCustomerLimit = input.perCustomerLimit;
  }

  // Validate the EFFECTIVE start/expiry pair — whichever of the two ends up
  // patched vs. left as the existing value — so e.g. changing only expiresAt
  // on a coupon that already has a startsAt still gets the "expiry after
  // start" check against that existing start date, not skipped just because
  // this particular call didn't touch startsAt.
  const effectiveStartsAt = input.startsAt !== undefined ? input.startsAt : existing[0].startsAt;
  const effectiveExpiresAt = input.expiresAt !== undefined ? input.expiresAt : existing[0].expiresAt;
  validateDateRange(effectiveStartsAt, effectiveExpiresAt, existing[0].startsAt);

  if (input.startsAt !== undefined) patch.startsAt = input.startsAt;
  if (input.expiresAt !== undefined) patch.expiresAt = input.expiresAt;
  if (input.isActive !== undefined) patch.isActive = input.isActive;

  if (Object.keys(patch).length === 0) return existing[0];

  const [updated] = await db
    .update(coupons)
    .set(patch)
    .where(eq(coupons.id, id))
    .returning();

  await logAdminAction(admin.id, "coupon.update", "coupon", id, { changes: input });

  revalidatePath("/studio/coupons");
  return updated;
}

export async function deleteCoupon(id: string): Promise<{ ok: true }> {
  const admin = await requireAdmin();

  const existing = await db
    .select({ usedCount: coupons.usedCount, code: coupons.code })
    .from(coupons)
    .where(eq(coupons.id, id))
    .limit(1);
  if (!existing[0]) throw new ActionError("Coupon not found");

  // If the coupon has been used, deactivate instead of delete — preserves
  // the historical reference on the orders.couponCode column.
  if (existing[0].usedCount > 0) {
    throw new ActionError(
      `Cannot delete "${existing[0].code}" — already used ${existing[0].usedCount} time(s). Deactivate it instead.`,
    );
  }

  // usedCount alone isn't enough anymore: it's only incremented once payment
  // is actually confirmed (see incrementCouponUsage in lib/db/queries/orders.ts),
  // so an order can be sitting mid-checkout with this code snapshotted onto
  // orders.couponCode while usedCount is still 0. Deleting the coupon out from
  // under it wouldn't break that order (couponCode is a plain snapshot, not a
  // foreign key) but would orphan the reference — nothing could look the code
  // back up. Check for any referencing order directly instead of trusting
  // usedCount to have caught it.
  if (await isCodeOnAnyOrder(existing[0].code)) {
    throw new ActionError(
      `Cannot delete "${existing[0].code}" — an order already references it. Deactivate it instead.`,
    );
  }

  await db.delete(coupons).where(eq(coupons.id, id));

  await logAdminAction(admin.id, "coupon.delete", "coupon", id);

  revalidatePath("/studio/coupons");
  return { ok: true };
}
