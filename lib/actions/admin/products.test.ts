import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
  replies: {} as Record<string, unknown[]>,
}));
vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: vi.fn(async () => ({ id: "admin-1" })) }));
vi.mock("@/lib/audit/log-admin-action", () => ({ logAdminAction: vi.fn() }));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { createVariant, deleteProduct, deleteVariants, updateProduct, updateVariants } from "./products";

/** Queues the rows (or the error) for the next query of a kind, e.g. "select products". */
const reply = (kind: string, rows: unknown) => void (h.replies[kind] ??= []).push(rows);
const ran = (kind: string) => h.fake.queries.filter((q) => `${q.op} ${q.table}` === kind);
function resetDb() {
  h.replies = {};
  h.fake = createFakeDb((q) => {
    const rows = h.replies[`${q.op} ${q.table}`]?.shift();
    if (rows instanceof Error) throw rows;
    return rows;
  });
}

const product = {
  id: "p-1",
  title: "Linen dress",
  slug: "linen-dress",
  styleCode: "DR001",
  basePrice: 259900,
  mrp: 299900 as number | null,
  status: "active",
};
const variant = (id: string, over: object = {}) => ({
  id,
  productId: "p-1",
  size: id.toUpperCase(),
  color: null as string | null,
  sku: `DR001-STD-${id.toUpperCase()}`,
  price: 259900,
  stock: 6,
  isActive: true,
  ...over,
});

const uniqueViolation = (constraint_name: string) =>
  Object.assign(new Error("duplicate key"), { code: "23505", constraint_name });

beforeEach(resetDb);

describe("updateProduct: a new selling price reaches the sizes", () => {
  const loadProduct = (over: object = {}) => {
    reply("select products", [{ ...product, ...over }]);
    reply("update products", [{ ...product, ...over }]);
  };

  it("moves the sizes on the old price, keeps the ones priced on their own, never touches stock", async () => {
    loadProduct();
    reply("select product_variants", [
      variant("m"),
      variant("s"),
      variant("xxl", { price: 279900 }),
    ]);

    const result = await updateProduct("p-1", { basePrice: 199900 });

    expect(result).toMatchObject({ movedVariantIds: ["m", "s"], keptOwnPrice: 1 });
    const [write] = ran("update product_variants");
    expect(write.set).toEqual({ price: 199900 });
    expect(write.where).toBe(`"product_variants"."id" in ('m', 's')`);
    expect(write.tx).not.toBeNull();
    expect(ran("update products")[0].tx).toBe(write.tx);
  });

  it("goes by the selling price in the database, read under a lock", async () => {
    // Another admin already moved it to 2,299; this screen still shows 2,599.
    loadProduct({ basePrice: 229900 });
    reply("select product_variants", [variant("m", { price: 229900 }), variant("s")]);
    const result = await updateProduct("p-1", { basePrice: 199900 });
    expect(result).toMatchObject({ movedVariantIds: ["m"], keptOwnPrice: 1 });
    expect(ran("select products")[0].forUpdate).toBe(true);
    // Checkout locks sizes in id order; so must this, or the two can deadlock.
    const [sizes] = ran("select product_variants");
    expect(sizes.forUpdate).toBe(true);
    expect(sizes.orderBy).toEqual(['"product_variants"."id" asc']);
  });

  it("doesn't call a size that is already on the new price its own price", async () => {
    loadProduct();
    reply("select product_variants", [variant("m", { price: 199900 })]);
    const result = await updateProduct("p-1", { basePrice: 199900 });
    expect(result).toMatchObject({ movedVariantIds: [], keptOwnPrice: 0 });
    expect(ran("update product_variants")).toHaveLength(0);
  });

  it("leaves the sizes alone when the price didn't change", async () => {
    loadProduct();
    const result = await updateProduct("p-1", { title: "New name", basePrice: 259900 });
    expect(result).toMatchObject({ movedVariantIds: [], keptOwnPrice: 0 });
    expect(ran("select product_variants")).toHaveLength(0);
  });

  it("refuses an MRP below a size's price, and names the size", async () => {
    loadProduct();
    reply("select product_variants", [variant("m"), variant("xxl", { price: 279900 })]);
    await expect(updateProduct("p-1", { mrp: 269900 })).rejects.toThrow(
      /Size XXL is priced at ₹2,799, above the MRP of ₹2,699/,
    );
    expect(ran("update products")).toHaveLength(0);
  });

  it("allows any size price when the product has no MRP", async () => {
    loadProduct({ mrp: null });
    reply("select product_variants", [variant("xxl", { price: 999900 })]);
    await updateProduct("p-1", { basePrice: 199900 });
    expect(ran("update products")).toHaveLength(1);
  });
});

describe("updateVariants", () => {
  const load = (...rows: ReturnType<typeof variant>[]) => {
    // Rows are locked one by one, in id order.
    for (const row of [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      reply("select product_variants", [row]);
    }
    reply("select products", [product]);
  };

  it("writes only the fields that were sent", async () => {
    load(variant("m"));
    reply("update product_variants", [variant("m", { price: 249900 })]);
    await updateVariants([{ id: "m", changes: { price: 249900 } }]);
    expect(ran("update product_variants")[0].set).toEqual({ price: 249900 });
    expect(ran("insert inventory_movements")).toHaveLength(0);
  });

  it("refuses a stock change when a sale has moved the stock since, and names the current number", async () => {
    load(variant("m", { stock: 4 }));
    await expect(
      updateVariants([{ id: "m", changes: { stock: 8, expectedStock: 6 } }]),
    ).rejects.toThrow(/Stock of Size M is now 4/);
    expect(ran("update product_variants")).toHaveLength(0);
    expect(ran("insert inventory_movements")).toHaveLength(0);
    expect(ran("select product_variants")[0].forUpdate).toBe(true);
  });

  it("refuses a stock change that doesn't say what stock it was based on", async () => {
    load(variant("m"));
    await expect(updateVariants([{ id: "m", changes: { stock: 8 } }])).rejects.toThrow(/is now 6/);
  });

  it("records the difference when the stock is as expected", async () => {
    load(variant("m"));
    reply("update product_variants", [variant("m", { stock: 8 })]);
    await updateVariants([{ id: "m", changes: { stock: 8, expectedStock: 6 } }]);
    expect(ran("insert inventory_movements")[0].values).toMatchObject({
      variantId: "m",
      delta: 2,
    });
    expect(ran("update product_variants")[0].set).toEqual({ stock: 8 });
  });

  it("refuses a size price above the MRP", async () => {
    load(variant("m"));
    await expect(updateVariants([{ id: "m", changes: { price: 309900 } }])).rejects.toThrow(
      /Size M is priced at ₹3,099, above the MRP of ₹2,999/,
    );
  });

  it("refuses tagging one size of an untagged product, but tags them all together", async () => {
    const all = [variant("m"), variant("s")];
    load(all[0]);
    reply("select product_variants", all);
    await expect(updateVariants([{ id: "m", changes: { color: "maroon" } }])).rejects.toThrow(
      /Save all changes/,
    );
    expect(ran("update product_variants")).toHaveLength(0);

    resetDb();
    load(...all);
    reply("select product_variants", all);
    await updateVariants([
      { id: "s", changes: { color: "maroon" } },
      { id: "m", changes: { color: "maroon" } },
    ]);
    expect(ran("update product_variants")).toHaveLength(2);
    expect(ran("update product_variants").every((q) => q.tx === 0)).toBe(true);
    // Locked in id order whatever order the screen sent them in.
    expect(ran("select product_variants").slice(0, 2).map((q) => q.where)).toEqual([
      `"product_variants"."id" = 'm'`,
      `"product_variants"."id" = 's'`,
    ]);
  });

  it("ignores switched-off sizes in the colour rule, and lets an odd one be switched off", async () => {
    const all = [variant("m"), variant("s", { color: "1" }), variant("xl", { isActive: false, color: "red" })];
    load(all[1]);
    reply("select product_variants", all);
    await updateVariants([{ id: "s", changes: { isActive: false } }]);
    expect(ran("update product_variants")).toHaveLength(1);
  });

  it("writes nothing at all when one of the sizes is refused", async () => {
    load(variant("m"), variant("s", { stock: 1 }));
    await expect(
      updateVariants([
        { id: "m", changes: { price: 249900 } },
        { id: "s", changes: { stock: 9, expectedStock: 6 } },
      ]),
    ).rejects.toThrow(/Stock of Size S is now 1/);
    expect(ran("update product_variants")).toHaveLength(0);
  });

  it("explains a taken SKU", async () => {
    load(variant("m"));
    reply("update product_variants", uniqueViolation("product_variants_sku_unique"));
    await expect(updateVariants([{ id: "m", changes: { sku: "DR001-X" } }])).rejects.toThrow(
      'SKU "DR001-X" is already taken',
    );
  });
});

describe("createVariant", () => {
  it("refuses a price above the MRP and stock that isn't a whole number", async () => {
    reply("select products", [{ ...product, categoryName: "Dresses" }]);
    await expect(createVariant("p-1", { size: "M", price: 309900 })).rejects.toThrow(
      /Size M is priced at ₹3,099, above the MRP/,
    );
    await expect(createVariant("p-1", { size: "M", price: 100, stock: 1.5 })).rejects.toThrow(
      /whole number/,
    );
    expect(ran("insert product_variants")).toHaveLength(0);
  });
});

describe("deleting sizes and products", () => {
  const orderedOnce = () => reply("select order_items", [{ variantId: "m" }]);
  const wantedByExchange = () => reply("select returns", [{ id: "r-1" }]);

  it("doesn't empty customers' bags when the delete is refused", async () => {
    for (const refuse of [orderedOnce, wantedByExchange]) {
      resetDb();
      reply("select product_variants", [{ id: "m", slug: "linen-dress" }]);
      refuse();
      await expect(deleteVariants(["m"])).rejects.toThrow(/Can't delete/);

      reply("select products", [product]);
      reply("select product_variants", [{ id: "m" }]);
      refuse();
      await expect(deleteProduct("p-1")).rejects.toThrow(/Can't delete/);

      expect(ran("delete cart_items")).toHaveLength(0);
      expect(ran("delete product_variants")).toHaveLength(0);
      expect(ran("delete products")).toHaveLength(0);
    }
  });

  it("removes all of a size's tags and their bag lines in one transaction", async () => {
    reply("select product_variants", [
      { id: "m1", slug: "linen-dress" },
      { id: "m2", slug: "linen-dress" },
    ]);
    await deleteVariants(["m1", "m2"]);
    for (const kind of ["delete cart_items", "delete product_variants"] as const) {
      const [query, ...rest] = ran(kind);
      expect(rest).toHaveLength(0);
      expect(query.where).toContain("in ('m1', 'm2')");
      expect(query.tx).toBe(0);
    }
  });
});
