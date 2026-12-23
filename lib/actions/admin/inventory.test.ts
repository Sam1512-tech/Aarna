import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
  /** Each page refreshed, with how the transaction stood at that moment. */
  refreshed: [] as Array<{ path: string; transaction: string }>,
}));
vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (path: string) =>
    void h.refreshed.push({ path, transaction: h.fake.transactions[0] }),
}));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: vi.fn(async () => ({ id: "admin-1" })) }));
vi.mock("@/lib/audit/log-admin-action", () => ({ logAdminAction: vi.fn() }));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { adjustStock, getInventory, getLowStockVariants } from "./inventory";

beforeEach(() => {
  h.refreshed = [];
  h.fake = createFakeDb((q) => {
    if (q.op !== "select") return [];
    if (q.table === "products") return [{ slug: "linen-dress" }];
    return q.forUpdate ? [{ productId: "p-1", stock: 4 }] : [];
  });
});

describe("adjustStock", () => {
  it("refreshes the storefront once the new stock is saved", async () => {
    await adjustStock({ variantId: "v-1", delta: 3, reason: "purchase" });
    for (const path of ["/", "/shop", "/product/linen-dress", "/studio/inventory"]) {
      expect(h.refreshed).toContainEqual({ path, transaction: "committed" });
    }
  });

  it("returns the saved stock, which may differ from what the screen worked out", async () => {
    const result = await adjustStock({ variantId: "v-1", delta: -1, reason: "adjustment" });
    expect(result).toEqual({ variantId: "v-1", previousStock: 4, newStock: 3 });
  });

  it("saves and refreshes nothing when stock would go below zero", async () => {
    await expect(
      adjustStock({ variantId: "v-1", delta: -5, reason: "adjustment" }),
    ).rejects.toThrow(/below 0/);
    expect(h.fake.queries.some((q) => q.op !== "select")).toBe(false);
    expect(h.refreshed).toEqual([]);
  });
});

describe("lists", () => {
  it("counts sold-out sizes as low stock, but only sizes a customer can see", async () => {
    await getLowStockVariants(5);
    const [query] = h.fake.queries;
    expect(query.where).toContain('"product_variants"."stock" <= 5');
    expect(query.where).not.toContain('"stock" >');
    expect(query.where).toContain('"product_variants"."is_active" = true');
    expect(query.where).toContain(`"products"."status" = 'active'`);
  });

  it("puts sizes with equal stock in a fixed order, so none is missed between pages", async () => {
    await getInventory({ page: 2 });
    expect(h.fake.queries[0].orderBy.at(-1)).toBe('"product_variants"."id" asc');
  });
});
