/** The bag (lib/actions/cart.ts): what can go in it, and what signing in does to it. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const h = vi.hoisted(() => ({
  product: { id: "v1", stock: 3, isActive: true, productStatus: "active", title: "Black Aura Dress" } as Record<string, unknown>,
  inBag: 0,
  lines: [] as Array<Record<string, unknown>>,
  guestCartStillThere: true,
  guestItems: [] as Array<Record<string, unknown>>,
  mergeFails: false,
  rateAllowed: true,
  priced: { ok: true, code: "WELCOME", discount: 100 } as Record<string, unknown>,
  cookieDeleted: false,
  auth: null as unknown as { data: { user: { id: string; email: string } | null }; error: Error | null },
  lookupFails: false,
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => ({ value: "guest-token" }),
    set: () => undefined,
    delete: () => void (h.cookieDeleted = true),
  }),
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => h.auth },
  }),
}));
vi.mock("@/lib/db/queries/customer-lookup", () => ({
  findCustomerForAuthUser: async () => {
    if (h.lookupFails) throw new Error("connection dropped");
    return { id: "cust-1" };
  },
}));
vi.mock("@/lib/security/rate-limit", () => ({
  RATE_LIMITS: { couponApplyByIp: {} },
  getClientIp: async () => "203.0.113.9",
  checkRateLimit: async () => ({ allowed: h.rateAllowed }),
}));
vi.mock("@/lib/cart/coupon", () => ({ priceCoupon: async () => h.priced }));

import { AuthRetryableFetchError, AuthSessionMissingError } from "@supabase/supabase-js";
import { createFakeDb } from "@/lib/test-utils/fake-db";
import { addToCart, applyCoupon, getCart, mergeGuestCartOnLogin } from "./cart";

function answer(q: FakeQuery) {
  if (q.op === "select" && q.table === "product_variants") return [h.product];
  if (q.op === "select" && q.table === "carts") {
    if (q.forUpdate) return h.guestCartStillThere ? [{ id: "guest-cart" }] : [];
    return [{ id: q.where.includes("guest-token") ? "guest-cart" : "my-cart" }];
  }
  if (q.op === "select" && q.table === "cart_items") {
    if (q.where.includes("guest-cart")) return h.guestItems;
    if (q.where.includes("variant_id")) return h.inBag ? [{ quantity: h.inBag }] : [];
    return h.lines;
  }
  if (q.op === "insert" && q.table === "cart_items" && q.tx !== null && h.mergeFails) {
    throw new Error("connection dropped");
  }
  return [];
}
const added = () => h.fake.queries.filter((q) => q.op === "insert" && q.table === "cart_items");

beforeEach(() => {
  h.product = { id: "v1", stock: 3, isActive: true, productStatus: "active", title: "Black Aura Dress" };
  h.inBag = 0;
  h.lines = [];
  h.guestCartStillThere = true;
  h.guestItems = [{ variantId: "v1", quantity: 1, addedAt: new Date(0), stock: 3 }];
  h.mergeFails = false;
  h.rateAllowed = true;
  h.cookieDeleted = false;
  h.auth = { data: { user: { id: "cust-1", email: "asha@example.com" } }, error: null };
  h.lookupFails = false;
  h.fake = createFakeDb(answer);
});

describe("addToCart", () => {
  it.each([{ productStatus: "archived" }, { productStatus: "draft" }, { isActive: false }])(
    "refuses something that's off the shop (%o)",
    async (over) => {
      h.product = { ...h.product, ...over };
      await expect(addToCart("v1", 1)).rejects.toThrow("no longer available");
      expect(added()).toEqual([]);
    },
  );

  it("having the last ones already isn't the same as sold out", async () => {
    h.inBag = 3;
    await expect(addToCart("v1", 1)).rejects.toThrow('You already have the last 3 of "Black Aura Dress"');
    h.product = { ...h.product, stock: 0 };
    h.inBag = 0;
    await expect(addToCart("v1", 1)).rejects.toThrow("just sold out");
  });
});

describe("getCart", () => {
  it("shows a product taken off the shop as unavailable, however many are left", async () => {
    const line = {
      variantId: "v1", quantity: 1, productId: "p1", productSlug: "aura", productTitle: "Aura",
      size: "M", color: null, unitPrice: 100, stock: 5, isActive: true,
    };
    h.lines = [
      { ...line, productStatus: "active" },
      { ...line, variantId: "v2", productStatus: "archived" },
      { ...line, variantId: "v3", productStatus: "active", isActive: false },
    ];
    expect((await getCart()).lines.map((l) => [l.stock, l.inStock])).toEqual([[5, true], [0, false], [0, false]]);
  });
});

describe("whose bag it is", () => {
  const cartsAsked = () => h.fake.queries.filter((q) => q.table === "carts").map((q) => q.where);

  it("signed out is a guest", async () => {
    h.auth = { data: { user: null }, error: new AuthSessionMissingError() };
    await getCart();
    expect(cartsAsked()).toEqual([expect.stringContaining("guest-token")]);
  });

  it.each([
    ["the database didn't answer", () => void (h.lookupFails = true)],
    [
      "the sign-in service didn't answer",
      () => void (h.auth = { data: { user: null }, error: new AuthRetryableFetchError("fetch failed", 0) }),
    ],
  ])("%s: fails, and never falls back to a guest's bag", async (_, breakIt) => {
    breakIt();
    await expect(getCart()).rejects.toThrow();
    await expect(addToCart("v1", 1)).rejects.toThrow();
    expect(cartsAsked()).toEqual([]);
    expect(added()).toEqual([]);
  });
});

describe("applyCoupon", () => {
  it("too many tries is 'later', not 'no' — so the bag keeps the coupon", async () => {
    h.rateAllowed = false;
    expect(await applyCoupon("welcome")).toMatchObject({ ok: false, tryLater: true });
    h.rateAllowed = true;
    h.priced = { ok: false, message: "Coupon has expired" };
    const refused = await applyCoupon("welcome");
    expect(refused).toMatchObject({ ok: false, message: "Coupon has expired" });
    expect(refused.tryLater).toBeUndefined();
  });
});

describe("mergeGuestCartOnLogin", () => {
  it("moves the pieces and drops the guest bag together", async () => {
    await mergeGuestCartOnLogin();
    const dropped = h.fake.queries.find((q) => q.op === "delete" && q.table === "carts")!;
    expect(added()).toHaveLength(1);
    expect(dropped.tx).toBe(added()[0].tx);
    expect(h.fake.transactions).toEqual(["committed"]);
    expect(h.cookieDeleted).toBe(true);
  });

  it("if it fails half-way nothing is moved and the guest bag is kept for next time", async () => {
    h.mergeFails = true;
    await expect(mergeGuestCartOnLogin()).rejects.toThrow("connection dropped");
    expect(h.fake.transactions).toEqual(["rolled back"]);
    expect(h.cookieDeleted).toBe(false);
  });

  it("two sign-ins at the same moment: the second finds nothing left to add", async () => {
    h.guestCartStillThere = false;
    await mergeGuestCartOnLogin();
    expect(added()).toEqual([]);
  });
});
