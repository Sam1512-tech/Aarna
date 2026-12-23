"use server";

import { and, asc, desc, eq, ilike, inArray, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/lib/db";
import { requireAdmin } from "@/lib/actions/auth";
import { sortBySize } from "@/lib/sizes";
import type { Product, ProductWithVariants } from "@/lib/types";
import { ActionError } from "@/lib/action-error";
import { logAdminAction } from "@/lib/audit/log-admin-action";
import type { VariantChanges } from "@/lib/admin/variant-changes";
import { inLockOrder } from "@/lib/db/queries/inventory";
import { applyProductImageOrder } from "@/lib/db/queries/product-images";
import { isUniqueViolation } from "@/lib/db/pg-error";
import { formatINR } from "@/lib/utils";

const {
  products,
  productVariants,
  productImages,
  categories,
  cartItems,
  orderItems,
  returns,
  inventoryMovements,
} = schema;

/**
 * Throws a friendly error if any variant has been ordered — order_items has
 * no cascade on variantId (by design, preserves order history), so a hard
 * delete would otherwise surface as a raw FK-violation error.
 */
async function guardOrderedVariants(variantIds: string[]): Promise<void> {
  if (variantIds.length === 0) return;

  const ordered = await db
    .select({ variantId: orderItems.variantId })
    .from(orderItems)
    .where(inArray(orderItems.variantId, variantIds));
  if (ordered.length > 0) {
    throw new ActionError(
      "Can't delete — this has already been ordered by a customer. Archive it instead to hide it from the storefront while keeping order history intact.",
    );
  }
}

/**
 * Throws if any variant is still the chosen replacement (desiredVariantId)
 * on a live, not-yet-shipped exchange. returns.desiredVariantId has ON
 * DELETE SET NULL (schema.ts), so a delete would otherwise succeed silently
 * and null it out from under createExchangeShipment (lib/actions/admin/
 * returns.ts) — an adversarial review on that feature found a real,
 * concurrent-delete race producing an outbound shipment for a variant whose
 * own stock never gets decremented, with no error surfaced anywhere.
 * "exchange_shipped"/"exchange_delivered"/"rejected" are excluded — those
 * exchanges are already resolved and don't need this variant anymore.
 */
async function guardDesiredVariantReferences(variantIds: string[]): Promise<void> {
  if (variantIds.length === 0) return;

  const referenced = await db
    .select({ id: returns.id })
    .from(returns)
    .where(
      and(
        inArray(returns.desiredVariantId, variantIds),
        ne(returns.status, "exchange_shipped"),
        ne(returns.status, "exchange_delivered"),
        ne(returns.status, "rejected"),
      ),
    )
    .limit(1);
  if (referenced.length > 0) {
    throw new ActionError(
      "Can't delete — a customer's pending exchange is waiting to receive this exact size/colour. Resolve or reject that exchange first.",
    );
  }
}

type ProductStatus = "draft" | "active" | "archived";
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function normalizeSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function validateSlug(slug: string): string {
  const normalized = normalizeSlug(slug);
  if (!normalized) throw new ActionError("Product slug is required");
  if (!SLUG_PATTERN.test(normalized)) {
    throw new ActionError("Slug must be lowercase letters, numbers, and hyphens only");
  }
  if (normalized.length > 220) throw new ActionError("Slug is too long (max 220 chars)");
  return normalized;
}

function validatePrice(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new ActionError(`${label} must be a non-negative integer in paise`);
  }
  return value;
}

function validateStock(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new ActionError("Stock must be a whole number, 0 or more");
  }
  return value;
}

/** No MRP on the product means the selling price is the MRP, so nothing to check. */
function assertWithinMrp(price: number, mrp: number | null, what: string): void {
  if (mrp !== null && price > mrp) {
    throw new ActionError(
      `${what} is priced at ${formatINR(price)}, above the MRP of ${formatINR(mrp)}. Lower that price or raise the MRP first.`,
    );
  }
}

function describeVariant(v: { size: string | null; color: string | null; sku: string }): string {
  return v.size ? `Size ${[v.size, v.color].filter(Boolean).join(" / ")}` : v.sku;
}

function revalidateProductConsumers(slug?: string) {
  revalidatePath("/", "layout");
  revalidatePath("/shop", "layout");
  if (slug) revalidatePath(`/product/${slug}`);
  revalidatePath("/studio/products");
}

// ── Style code / SKU generation ─────────────────────────────────────────────
//
// A "style code" (e.g. "DR001") is a short per-product code derived from its
// category, assigned once at creation. Variant SKUs are built from it plus a
// short color + size code (e.g. "DR001-MRN-M"), so every tag is legible on a
// hang tag or in a spreadsheet without the admin having to invent one.

function categoryPrefixFrom(categoryName: string | null): string {
  const letters = (categoryName ?? "").replace(/[^a-zA-Z]/g, "").toUpperCase();
  return (letters.slice(0, 2) || "PR").padEnd(2, "X");
}

function colorCodeFrom(color: string | undefined): string {
  const letters = (color ?? "").replace(/[^a-zA-Z]/g, "").toUpperCase();
  return letters.slice(0, 3) || "STD";
}

function sizeCodeFrom(size: string | undefined): string {
  const cleaned = (size ?? "").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  return cleaned.slice(0, 4) || "OS";
}

async function nextStyleCode(categoryName: string | null): Promise<string> {
  const prefix = categoryPrefixFrom(categoryName);
  const existing = await db
    .select({ styleCode: products.styleCode })
    .from(products)
    .where(sql`${products.styleCode} like ${prefix + "%"}`);

  let max = 0;
  const pattern = new RegExp(`^${prefix}(\\d+)$`);
  for (const row of existing) {
    const match = row.styleCode ? row.styleCode.match(pattern) : null;
    if (match) max = Math.max(max, Number.parseInt(match[1], 10));
  }
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

async function generateUniqueSku(
  styleCode: string,
  color: string | undefined,
  size: string | undefined,
): Promise<string> {
  const base = `${styleCode}-${colorCodeFrom(color)}-${sizeCodeFrom(size)}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const clash = await db
      .select({ id: productVariants.id })
      .from(productVariants)
      .where(eq(productVariants.sku, candidate))
      .limit(1);
    if (!clash[0]) return candidate;
  }
  throw new ActionError("couldn't generate a unique SKU — enter one manually");
}

// nextStyleCode()/generateUniqueSku() above compute their candidate by
// scanning existing rows with no locking, so two concurrent creates can
// compute the *same* "next" value and race for the same insert. The unique
// constraint correctly stops the losing row from being written, but a raw,
// uncaught PostgresError from that insert would otherwise surface to the
// admin as Next.js's generic masked production error (see the "Prod error
// masking fixed Jul 11" note in CLAUDE.md) instead of something actionable.
// The helpers below catch that specific race and either retry with a fresh
// candidate (style code, and auto-generated SKUs) or rethrow a friendly
// ActionError (manually-entered SKUs, which we must not silently change).
const MAX_UNIQUE_RETRY_ATTEMPTS = 5;

async function insertProductRetryingStyleCode(
  categoryName: string | null,
  buildValues: (styleCode: string) => typeof products.$inferInsert,
): Promise<Product> {
  for (let attempt = 1; attempt <= MAX_UNIQUE_RETRY_ATTEMPTS; attempt++) {
    const styleCode = await nextStyleCode(categoryName);
    try {
      const [created] = await db.insert(products).values(buildValues(styleCode)).returning();
      return created;
    } catch (err) {
      if (!isUniqueViolation(err, "products_style_code_unique")) throw err;
      if (attempt === MAX_UNIQUE_RETRY_ATTEMPTS) {
        throw new ActionError("Couldn't generate a unique style code — please try again.");
      }
      // Another concurrent create just took this style code — loop, which
      // recomputes nextStyleCode() against the now-updated row set.
    }
  }
  throw new ActionError("Couldn't generate a unique style code — please try again.");
}

/** Legacy products created before style codes existed — backfill lazily, same race as above. */
async function backfillStyleCode(
  productId: string,
  categoryName: string | null,
): Promise<string> {
  for (let attempt = 1; attempt <= MAX_UNIQUE_RETRY_ATTEMPTS; attempt++) {
    const styleCode = await nextStyleCode(categoryName);
    try {
      await db.update(products).set({ styleCode }).where(eq(products.id, productId));
      return styleCode;
    } catch (err) {
      if (!isUniqueViolation(err, "products_style_code_unique")) throw err;
      if (attempt === MAX_UNIQUE_RETRY_ATTEMPTS) {
        throw new ActionError("Couldn't generate a unique style code — please try again.");
      }
    }
  }
  throw new ActionError("Couldn't generate a unique style code — please try again.");
}

async function insertVariantRetryingSku(
  productId: string,
  styleCode: string,
  input: CreateVariantInput,
  price: number,
): Promise<typeof productVariants.$inferSelect> {
  let sku = input.sku?.trim();
  const isGenerated = !sku;

  if (sku) {
    // Manually entered — enforce the existing exact-match uniqueness UX.
    // We must not silently substitute a different SKU than what the admin
    // typed, so a genuine race here rethrows rather than retrying.
    const skuClash = await db
      .select({ id: productVariants.id })
      .from(productVariants)
      .where(eq(productVariants.sku, sku))
      .limit(1);
    if (skuClash[0]) throw new ActionError(`SKU "${sku}" is already taken`);
  } else {
    sku = await generateUniqueSku(styleCode, input.color, input.size);
  }

  const siblings = await db
    .select({ color: productVariants.color })
    .from(productVariants)
    .where(and(eq(productVariants.productId, productId), eq(productVariants.isActive, true)));
  assertConsistentColorTagging([input.color?.trim() || null, ...siblings.map((s) => s.color)]);

  const maxAttempts = isGenerated ? MAX_UNIQUE_RETRY_ATTEMPTS : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const [created] = await db
        .insert(productVariants)
        .values({
          productId,
          size: input.size?.trim() || null,
          color: input.color?.trim() || null,
          sku,
          price,
          stock: input.stock ?? 0,
          weightGrams: input.weightGrams ?? null,
        })
        .returning();
      return created;
    } catch (err) {
      // Size/color clash isn't a SKU race — a fresh SKU wouldn't fix it, so
      // fail immediately instead of burning retry attempts.
      if (isUniqueViolation(err, "variant_product_size_color_idx")) {
        throw new ActionError(
          "A variant with this size and color already exists for this product.",
        );
      }
      if (!isUniqueViolation(err, "product_variants_sku_unique")) throw err;
      if (isGenerated && attempt < maxAttempts) {
        sku = await generateUniqueSku(styleCode, input.color, input.size);
        continue;
      }
      throw new ActionError(`SKU "${sku}" is already taken — please try again`);
    }
  }
  throw new ActionError("Couldn't generate a unique SKU — please try again");
}

// ── Product CRUD ─────────────────────────────────────────────────────────────

export interface AdminProductFilters {
  status?: ProductStatus;
  categoryId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface AdminProductListResult {
  items: Product[];
  total: number;
  page: number;
  pageSize: number;
}

export async function getAdminProducts(
  filters: AdminProductFilters = {},
): Promise<AdminProductListResult> {
  await requireAdmin();

  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.max(1, Math.min(100, filters.pageSize ?? 24));
  const offset = (page - 1) * pageSize;

  const conditions = [];
  if (filters.status) conditions.push(eq(products.status, filters.status));
  if (filters.categoryId) conditions.push(eq(products.categoryId, filters.categoryId));
  if (filters.search?.trim()) {
    conditions.push(ilike(products.title, `%${filters.search.trim()}%`));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [items, totalRows] = await Promise.all([
    db
      .select()
      .from(products)
      .where(whereClause)
      .orderBy(desc(products.createdAt), desc(products.id))
      .limit(pageSize)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(products)
      .where(whereClause),
  ]);

  return { items, total: totalRows[0]?.count ?? 0, page, pageSize };
}

export async function getAdminProductDetail(
  id: string,
): Promise<ProductWithVariants | null> {
  await requireAdmin();

  const product = await db
    .select()
    .from(products)
    .where(eq(products.id, id))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!product) return null;

  const [variantRows, images, category] = await Promise.all([
    db
      .select()
      .from(productVariants)
      .where(eq(productVariants.productId, id))
      .orderBy(asc(productVariants.createdAt)),
    db
      .select()
      .from(productImages)
      .where(eq(productImages.productId, id))
      .orderBy(asc(productImages.sortOrder)),
    product.categoryId
      ? db
          .select()
          .from(categories)
          .where(eq(categories.id, product.categoryId))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  // Garment size order (XS, S, M, L, XL) — the admin's size groups are
  // rendered in this array's order, so an alphabetical DB sort put "L"
  // before "S" here too.
  const variants = sortBySize(variantRows);

  return { ...product, variants, images, category };
}

export interface CreateProductInput {
  title: string;
  slug: string;
  description?: string;
  fabric?: string;
  washCare?: string;
  basePrice: number; // selling price in paise
  mrp?: number; // MRP in paise (separate from selling price for discounted items)
  categoryId?: string;
  status?: ProductStatus;
}

export async function createProduct(input: CreateProductInput): Promise<Product> {
  const admin = await requireAdmin();

  const title = input.title.trim();
  if (!title) throw new ActionError("Product title is required");

  const slug = validateSlug(input.slug);
  const basePrice = validatePrice(input.basePrice, "Selling price");
  const mrp = input.mrp !== undefined ? validatePrice(input.mrp, "MRP") : null;

  if (mrp !== null && mrp < basePrice) {
    throw new ActionError("MRP cannot be lower than the selling price");
  }

  // Slug uniqueness
  const existing = await db
    .select({ id: products.id })
    .from(products)
    .where(eq(products.slug, slug))
    .limit(1);
  if (existing[0]) throw new ActionError(`Slug "${slug}" is already taken`);

  let categoryName: string | null = null;
  if (input.categoryId) {
    const cat = await db
      .select({ name: categories.name })
      .from(categories)
      .where(eq(categories.id, input.categoryId))
      .limit(1);
    categoryName = cat[0]?.name ?? null;
  }

  const created = await insertProductRetryingStyleCode(categoryName, (styleCode) => ({
    title,
    slug,
    styleCode,
    description: input.description?.trim() || null,
    fabric: input.fabric?.trim() || null,
    washCare: input.washCare?.trim() || null,
    basePrice,
    mrp,
    categoryId: input.categoryId ?? null,
    status: input.status ?? "draft",
  }));

  revalidateProductConsumers(slug);
  await logAdminAction(admin.id, "product.create", "product", created.id, {
    title: created.title,
    slug: created.slug,
  });
  return created;
}

export interface UpdateProductInput {
  title?: string;
  slug?: string;
  description?: string | null;
  fabric?: string | null;
  washCare?: string | null;
  basePrice?: number;
  mrp?: number | null;
  categoryId?: string | null;
  status?: ProductStatus;
}

export interface UpdateProductResult {
  product: Product;
  /** Sizes whose price followed the new selling price. */
  movedVariantIds: string[];
  /** Sizes left alone because they were priced on their own. */
  keptOwnPrice: number;
}

/**
 * Customers are charged the size's own price, not the product's selling price,
 * so a new selling price has to reach the sizes: the ones still on the old
 * selling price follow it, the ones priced differently on purpose stay. Stock is
 * never touched here.
 */
export async function updateProduct(
  id: string,
  input: UpdateProductInput,
): Promise<UpdateProductResult> {
  const admin = await requireAdmin();

  const result = await db.transaction(async (tx) => {
    // Locked, so "the old selling price" is the one in the database and not
    // whatever this admin's screen still shows.
    const [current] = await tx
      .select()
      .from(products)
      .where(eq(products.id, id))
      .for("update");
    if (!current) throw new ActionError("Product not found");

    const patch: Partial<typeof products.$inferInsert> = { updatedAt: new Date() };

    if (input.title !== undefined) {
      const trimmed = input.title.trim();
      if (!trimmed) throw new ActionError("Product title cannot be empty");
      patch.title = trimmed;
    }

    if (input.slug !== undefined) {
      const newSlug = validateSlug(input.slug);
      if (newSlug !== current.slug) {
        const collision = await tx
          .select({ id: products.id })
          .from(products)
          .where(eq(products.slug, newSlug))
          .limit(1);
        if (collision[0]) throw new ActionError(`Slug "${newSlug}" is already taken`);
      }
      patch.slug = newSlug;
    }

    if (input.description !== undefined) patch.description = input.description;
    if (input.fabric !== undefined) patch.fabric = input.fabric;
    if (input.washCare !== undefined) patch.washCare = input.washCare;
    if (input.categoryId !== undefined) patch.categoryId = input.categoryId;
    if (input.status !== undefined) patch.status = input.status;

    if (input.basePrice !== undefined) {
      patch.basePrice = validatePrice(input.basePrice, "Selling price");
    }
    if (input.mrp !== undefined) {
      patch.mrp = input.mrp === null ? null : validatePrice(input.mrp, "MRP");
    }

    const basePrice = patch.basePrice ?? current.basePrice;
    const mrp = patch.mrp === undefined ? current.mrp : patch.mrp;
    if (mrp !== null && mrp < basePrice) {
      throw new ActionError("MRP cannot be lower than the selling price");
    }

    let movedVariantIds: string[] = [];
    let keptOwnPrice = 0;
    const priceChanged = basePrice !== current.basePrice;
    if (priceChanged || mrp !== current.mrp) {
      // Locked in id order, the order a checkout locks sizes in, so the two
      // wait for each other instead of deadlocking.
      const sizes = await tx
        .select({
          id: productVariants.id,
          size: productVariants.size,
          color: productVariants.color,
          sku: productVariants.sku,
          price: productVariants.price,
        })
        .from(productVariants)
        .where(eq(productVariants.productId, id))
        .orderBy(asc(productVariants.id))
        .for("update");

      const ownPrice = sizes.filter((v) => v.price !== current.basePrice);
      for (const v of ownPrice) assertWithinMrp(v.price, mrp, describeVariant(v));

      if (priceChanged) {
        movedVariantIds = sizes.filter((v) => v.price === current.basePrice).map((v) => v.id);
        keptOwnPrice = ownPrice.filter((v) => v.price !== basePrice).length;
        if (movedVariantIds.length > 0) {
          await tx
            .update(productVariants)
            .set({ price: basePrice })
            .where(inArray(productVariants.id, movedVariantIds));
        }
      }
    }

    const [product] = await tx
      .update(products)
      .set(patch)
      .where(eq(products.id, id))
      .returning();
    return { product, movedVariantIds, keptOwnPrice };
  });

  revalidateProductConsumers(result.product.slug);
  await logAdminAction(admin.id, "product.update", "product", id, {
    changes: input,
    ...(result.movedVariantIds.length > 0
      ? { sizePricesChanged: result.movedVariantIds.length }
      : {}),
  });
  return result;
}

/**
 * Deletes sizes (or their whole product) together with the bag lines holding
 * them. Unlike an order, a bag is not a record, so it doesn't block a delete.
 * It is only cleared once every check has passed and in the same transaction:
 * a refused delete must not empty customers' bags.
 */
async function deleteWithCartLines(
  variantIds: string[],
  remove: (tx: Tx) => Promise<unknown>,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (variantIds.length > 0) {
      await tx.delete(cartItems).where(inArray(cartItems.variantId, variantIds));
    }
    await remove(tx);
  });
}

export async function deleteProduct(id: string): Promise<{ ok: true }> {
  const admin = await requireAdmin();

  const existing = await db
    .select({ slug: products.slug })
    .from(products)
    .where(eq(products.id, id))
    .limit(1);
  if (!existing[0]) throw new ActionError("Product not found");

  const variants = await db
    .select({ id: productVariants.id })
    .from(productVariants)
    .where(eq(productVariants.productId, id));
  const variantIds = variants.map((v) => v.id);
  await guardOrderedVariants(variantIds);
  await guardDesiredVariantReferences(variantIds);

  // Variants + images cascade-delete via FK ON DELETE CASCADE in schema
  await deleteWithCartLines(variantIds, (tx) => tx.delete(products).where(eq(products.id, id)));

  revalidateProductConsumers(existing[0].slug);
  await logAdminAction(admin.id, "product.delete", "product", id);
  return { ok: true };
}

// ── Variant CRUD ─────────────────────────────────────────────────────────────

/**
 * A product's active variants must be uniformly tagged with a colour or
 * uniformly untagged — never a mix. The storefront PDP pre-selects a default
 * colour from whichever variant loads first, then filters every size
 * against that selection; one stray non-null colour on an otherwise
 * colourless product silently makes every other size look sold out despite
 * having stock (this exact bug shipped on Floral Corset Dress — a single
 * variant's colour field held "1" while its siblings were all null). Pass the
 * colours of every active size as the write would leave them.
 */
function assertConsistentColorTagging(activeColors: (string | null)[]): void {
  if (activeColors.some((c) => c !== null) && activeColors.some((c) => c === null)) {
    throw new ActionError(
      "Some active sizes would have a colour tag and others wouldn't, and customers would then see the untagged ones as sold out. Give every active size a colour, or clear them all, then press Save all changes.",
    );
  }
}

export interface CreateVariantInput {
  size?: string;
  color?: string;
  sku?: string; // blank/omitted = auto-generate from the product's style code
  price: number;
  stock?: number;
  weightGrams?: number;
}

export async function createVariant(
  productId: string,
  input: CreateVariantInput,
) {
  const admin = await requireAdmin();

  const price = validatePrice(input.price, "Variant price");
  validateStock(input.stock ?? 0);

  // Verify product exists
  const product = await db
    .select({
      id: products.id,
      slug: products.slug,
      styleCode: products.styleCode,
      mrp: products.mrp,
      categoryName: categories.name,
    })
    .from(products)
    .leftJoin(categories, eq(products.categoryId, categories.id))
    .where(eq(products.id, productId))
    .limit(1);
  if (!product[0]) throw new ActionError("Product not found");
  assertWithinMrp(price, product[0].mrp, input.size?.trim() ? `Size ${input.size.trim()}` : "This tag");

  // Legacy products created before style codes existed — backfill lazily.
  let styleCode = product[0].styleCode;
  if (!styleCode) {
    styleCode = await backfillStyleCode(productId, product[0].categoryName);
  }

  const created = await insertVariantRetryingSku(productId, styleCode, input, price);

  revalidateProductConsumers(product[0].slug);
  await logAdminAction(admin.id, "variant.create", "product_variant", created.id, {
    productId,
    sku: created.sku,
    size: input.size,
    color: input.color,
  });
  return created;
}

export interface VariantUpdate {
  id: string;
  changes: VariantChanges;
}

/**
 * Saves one or more sizes of a product, all or none. They go together because
 * the colour rule looks at the product as a whole: tagging sizes one by one is
 * refused at the first one, tagging them all at once is fine.
 *
 * Only the fields sent are written. A stock change also carries the stock the
 * admin was looking at, and is refused if a sale has moved it since: writing the
 * typed number would bring the sold pieces back.
 */
export async function updateVariants(updates: VariantUpdate[]) {
  const admin = await requireAdmin();
  if (updates.length === 0) return [];
  const inOrder = inLockOrder(updates.map((u) => ({ variantId: u.id, changes: u.changes })));

  const { saved, slug } = await db.transaction(async (tx) => {
    const rows = new Map<string, typeof productVariants.$inferSelect>();
    for (const { variantId } of inOrder) {
      const [row] = await tx
        .select()
        .from(productVariants)
        .where(eq(productVariants.id, variantId))
        .for("update");
      if (!row) throw new ActionError("That size no longer exists. Refresh the page.");
      rows.set(variantId, row);
    }

    const productIds = new Set([...rows.values()].map((r) => r.productId));
    if (productIds.size > 1) throw new ActionError("Save one product at a time");
    const [productId] = productIds;

    const [product] = await tx
      .select({ slug: products.slug, mrp: products.mrp })
      .from(products)
      .where(eq(products.id, productId))
      .limit(1);

    const patches = new Map<string, Partial<typeof productVariants.$inferInsert>>();
    for (const { variantId, changes } of inOrder) {
      const row = rows.get(variantId)!;
      const patch: Partial<typeof productVariants.$inferInsert> = {};
      // Blank must land as null, not "", or it'd read as "tagged" to the
      // colour check (and to the storefront) despite looking blank here.
      if (changes.color !== undefined) patch.color = changes.color?.trim() || null;
      if (changes.sku !== undefined) {
        patch.sku = changes.sku.trim();
        if (!patch.sku) throw new ActionError("SKU cannot be empty");
      }
      if (changes.price !== undefined) {
        patch.price = validatePrice(changes.price, "Variant price");
        assertWithinMrp(patch.price, product?.mrp ?? null, describeVariant(row));
      }
      if (changes.isActive !== undefined) patch.isActive = changes.isActive;
      if (changes.stock !== undefined) {
        patch.stock = validateStock(changes.stock);
        if (changes.expectedStock !== row.stock) {
          throw new ActionError(
            `Stock of ${describeVariant(row)} is now ${row.stock}. It changed while this page was open, so nothing was saved. Refresh the page and enter the stock again.`,
          );
        }
      }
      patches.set(variantId, patch);
    }

    // Switching a size off can't create a mix, so only a size that ends up on
    // with a changed colour or state calls for the check.
    const needsColorCheck = inOrder.some(({ variantId }) => {
      const patch = patches.get(variantId)!;
      const touched = patch.color !== undefined || patch.isActive !== undefined;
      return touched && { ...rows.get(variantId)!, ...patch }.isActive;
    });
    if (needsColorCheck) {
      const all = await tx
        .select({
          id: productVariants.id,
          color: productVariants.color,
          isActive: productVariants.isActive,
        })
        .from(productVariants)
        .where(eq(productVariants.productId, productId));
      assertConsistentColorTagging(
        all
          .map((v) => ({ ...v, ...patches.get(v.id) }))
          .filter((v) => v.isActive)
          .map((v) => v.color),
      );
    }

    const saved = [];
    for (const [variantId, patch] of patches) {
      const row = rows.get(variantId)!;
      if (Object.keys(patch).length === 0) {
        saved.push(row);
        continue;
      }
      // The same trail Adjust stock leaves on /studio/inventory, which treats
      // inventory_movements as the record of every stock change.
      const delta = (patch.stock ?? row.stock) - row.stock;
      if (delta !== 0) {
        await tx.insert(inventoryMovements).values({
          variantId,
          delta,
          reason: "adjustment",
          note: "Edited via product form (stock field)",
        });
      }
      try {
        const [updated] = await tx
          .update(productVariants)
          .set(patch)
          .where(eq(productVariants.id, variantId))
          .returning();
        saved.push(updated);
      } catch (err) {
        if (isUniqueViolation(err, "variant_product_size_color_idx")) {
          throw new ActionError(
            "A variant with this size and color already exists for this product.",
          );
        }
        if (isUniqueViolation(err, "product_variants_sku_unique")) {
          throw new ActionError(`SKU "${patch.sku}" is already taken`);
        }
        throw err;
      }
    }
    return { saved, slug: product?.slug };
  });

  revalidateProductConsumers(slug);
  if (updates.some((u) => u.changes.stock !== undefined)) revalidatePath("/studio/inventory");
  for (const { id, changes } of updates) {
    await logAdminAction(admin.id, "variant.update", "product_variant", id, { changes });
  }
  return saved;
}

/** Deletes sizes, all or none: removing a size never leaves half its tags behind. */
export async function deleteVariants(variantIds: string[]): Promise<{ ok: true }> {
  const admin = await requireAdmin();
  if (variantIds.length === 0) return { ok: true };

  const existing = await db
    .select({ id: productVariants.id, slug: products.slug })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(inArray(productVariants.id, variantIds));
  if (existing.length === 0) throw new ActionError("Variant not found");

  await guardOrderedVariants(variantIds);
  await guardDesiredVariantReferences(variantIds);
  await deleteWithCartLines(variantIds, (tx) =>
    tx.delete(productVariants).where(inArray(productVariants.id, variantIds)),
  );

  for (const slug of new Set(existing.map((v) => v.slug))) revalidateProductConsumers(slug);
  for (const { id } of existing) {
    await logAdminAction(admin.id, "variant.delete", "product_variant", id);
  }
  return { ok: true };
}

// ── Image CRUD ───────────────────────────────────────────────────────────────

export interface AddProductImageInput {
  url: string;
  altText?: string;
  variantColor?: string;
  sortOrder?: number;
}

export async function addProductImage(
  productId: string,
  input: AddProductImageInput,
) {
  const admin = await requireAdmin();

  if (!input.url.trim()) throw new ActionError("Image URL is required");

  const product = await db
    .select({ slug: products.slug })
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  if (!product[0]) throw new ActionError("Product not found");

  const nextSort =
    input.sortOrder ??
    ((
      await db
        .select({ max: sql<number>`coalesce(max(${productImages.sortOrder}), -1) + 1` })
        .from(productImages)
        .where(eq(productImages.productId, productId))
    )[0]?.max ?? 0);

  const [created] = await db
    .insert(productImages)
    .values({
      productId,
      url: input.url.trim(),
      altText: input.altText?.trim() || null,
      variantColor: input.variantColor?.trim() || null,
      sortOrder: nextSort,
    })
    .returning();

  revalidateProductConsumers(product[0].slug);
  await logAdminAction(admin.id, "product_image.create", "product_image", created.id, {
    productId,
    url: input.url,
  });
  return created;
}

export async function removeProductImage(imageId: string): Promise<{ ok: true }> {
  const admin = await requireAdmin();

  const existing = await db
    .select({ productId: productImages.productId })
    .from(productImages)
    .where(eq(productImages.id, imageId))
    .limit(1);
  if (!existing[0]) throw new ActionError("Image not found");

  await db.delete(productImages).where(eq(productImages.id, imageId));

  const product = await db
    .select({ slug: products.slug })
    .from(products)
    .where(eq(products.id, existing[0].productId))
    .limit(1);
  revalidateProductConsumers(product[0]?.slug);
  await logAdminAction(admin.id, "product_image.delete", "product_image", imageId);
  return { ok: true };
}

/**
 * Saves a new picture order for a product (the admin drags pictures around).
 * `orderedImageIds` is the order the admin's screen is showing; the first
 * picture is the one shown in listings and first on the product page. Every
 * storefront surface already sorts by `sort_order`, so rewriting it here is all
 * a reorder needs. Returns the saved order so the screen can sync to it.
 */
export async function reorderProductImages(
  productId: string,
  orderedImageIds: string[],
): Promise<{ id: string; sortOrder: number }[]> {
  const admin = await requireAdmin();

  const product = await db
    .select({ slug: products.slug })
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  if (!product[0]) throw new ActionError("Product not found");

  const saved = await db.transaction((tx) =>
    applyProductImageOrder(tx, productId, orderedImageIds),
  );

  revalidateProductConsumers(product[0].slug);
  await logAdminAction(admin.id, "product_image.reorder", "product", productId, {
    order: saved.map((s) => s.id),
  });
  return saved;
}
