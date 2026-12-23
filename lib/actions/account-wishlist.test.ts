/**
 * getWishlist (lib/actions/account.ts): what counts as "can still be bought".
 * Runs the real action; only the database and the signed-in customer are fake.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  /** Columns the action asked the database for. */
  selected: [] as string[],
}));

vi.mock("@/lib/db", async () => {
  const schema = await vi.importActual<typeof import("@/lib/db/schema")>("@/lib/db/schema");
  // Hands back only the columns that were selected, so a rule that reads a
  // column the query forgot to ask for fails here instead of in production.
  const query = (columns: Record<string, unknown>, rows: Array<Record<string, unknown>>) => {
    const result = rows.map((r) => Object.fromEntries(Object.keys(columns).map((k) => [k, r[k]])));
    const q: object = Object.assign(Promise.resolve(result), {
      innerJoin: () => q,
      where: () => q,
      orderBy: () => q,
    });
    return q;
  };
  return {
    schema,
    db: {
      select: (columns: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table !== schema.wishlists) return query(columns, []);
          h.selected = Object.keys(columns);
          return query(columns, h.rows);
        },
      }),
    },
  };
});
vi.mock("@/lib/actions/auth", () => ({ getCurrentCustomer: async () => ({ id: "cust-1" }) }));
vi.mock("@/lib/whatsapp/notify", () => ({ notifyWhatsApp: vi.fn(), firstNameFromAddress: vi.fn() }));

import { getWishlist } from "./account";

const saved = (over: Record<string, unknown>) => ({
  variantId: "v1",
  addedAt: new Date(0),
  productId: "p1",
  productSlug: "piece",
  productTitle: "Piece",
  variantPrice: 249900,
  size: "M",
  color: null,
  sku: "SKU",
  inStock: 4,
  isActive: true,
  productStatus: "active",
  ...over,
});

beforeEach(() => {
  h.rows = [];
  h.selected = [];
});

describe("getWishlist stock", () => {
  it("shows the real stock of a piece that is on sale in the shop", async () => {
    h.rows = [saved({})];
    expect(await getWishlist()).toMatchObject([{ stock: 4, inStock: true, price: 249900 }]);
  });

  it.each(["archived", "draft"])("shows a %s product as unavailable, however much stock its size has", async (productStatus) => {
    h.rows = [saved({ productStatus })];
    expect(await getWishlist()).toMatchObject([{ stock: 0, inStock: false }]);
    expect(h.selected).toContain("productStatus");
  });

  it("shows a switched-off size as unavailable", async () => {
    h.rows = [saved({ isActive: false })];
    expect(await getWishlist()).toMatchObject([{ stock: 0, inStock: false }]);
  });
});
