/**
 * `createAddress` (lib/actions/account.ts): saving an address that's already in
 * the customer's book must not add a second copy — checkout saves the address
 * on every successful submit, so a retry after a cancelled payment used to pile
 * up duplicates. Runs the REAL action; the database is an in-memory fake.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  customerId: string;
  fullName: string;
  phone: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  pincode: string;
  isDefault: boolean;
};

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  nextId: 1,
  /** Who is signed in. */
  customerId: "cust-1",
  /** Which row the "make this one the default" update should hit. */
  promoteId: "",
}));

vi.mock("@/lib/db", () => {
  const addresses = { __t: "addresses", customerId: "customerId", id: "id" };
  const db = {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve(h.rows.filter((r) => r.customerId === h.customerId).map((r) => ({ ...r }))),
      }),
    }),
    update: () => ({
      set: (patch: Partial<Row>) => ({
        where: () => {
          // The action only ever updates "all of this customer's addresses" (unset
          // default) or "this one address" (set default); the fake tells them
          // apart by the patch.
          if (patch.isDefault === false) h.rows.forEach((r) => (r.isDefault = false));
          const promote = patch.isDefault === true;
          return Object.assign(Promise.resolve(undefined), {
            returning: async () => {
              if (!promote) return [];
              const target = h.rows.find((r) => r.id === h.promoteId);
              if (target) target.isDefault = true;
              return target ? [{ ...target }] : [];
            },
          });
        },
      }),
    }),
    insert: () => ({
      values: (v: Omit<Row, "id">) => ({
        returning: async () => {
          const row = { ...v, id: `addr-${h.nextId++}` } as Row;
          h.rows.push(row);
          return [{ ...row }];
        },
      }),
    }),
  };
  return { db, schema: { addresses, customers: {}, orders: {}, orderItems: {}, returns: {}, wishlists: {}, wishlistItems: {}, products: {}, productVariants: {}, productImages: {}, reviews: {}, categories: {} } };
});
vi.mock("@/lib/actions/auth", () => ({ getCurrentCustomer: async () => ({ id: h.customerId, email: "asha@example.com" }) }));
vi.mock("@/lib/whatsapp/notify", () => ({ notifyWhatsApp: async () => undefined, firstNameFromAddress: () => "Asha" }));
vi.mock("@/lib/action-error", () => ({ ActionError: class extends Error {} }));
vi.mock("@/lib/db/postgres-error", () => ({ postgresErrorCode: () => null }));
vi.mock("drizzle-orm", async (orig) => {
  const actual = await orig<typeof import("drizzle-orm")>();
  return { ...actual, eq: () => ({}), and: () => ({}), desc: () => ({}), inArray: () => ({}) };
});

import { createAddress } from "./account";

const ADDRESS = {
  fullName: "Asha Rao",
  phone: "9876543210",
  line1: "12, 3rd Cross, Indiranagar",
  line2: "Near the park",
  city: "Bengaluru",
  state: "Karnataka",
  pincode: "560038",
};

beforeEach(() => {
  h.rows = [];
  h.nextId = 1;
  h.customerId = "cust-1";
  h.promoteId = "";
});

describe("createAddress", () => {
  it("saves a new address, and the very first one becomes the default", async () => {
    const created = await createAddress(ADDRESS);
    expect(h.rows).toHaveLength(1);
    expect(created.isDefault).toBe(true);
  });

  it("saving the same address again (a retry) returns the existing row — no copy", async () => {
    const first = await createAddress(ADDRESS);
    const again = await createAddress({ ...ADDRESS });
    expect(h.rows).toHaveLength(1);
    expect(again.id).toBe(first.id);
  });

  it("the same address typed differently (case, spacing, +91 on the phone) is still the same one", async () => {
    await createAddress(ADDRESS);
    await createAddress({ ...ADDRESS, fullName: "asha  rao", phone: "+91 98765 43210", city: "BENGALURU" });
    expect(h.rows).toHaveLength(1);
  });

  it("a genuinely different address is added", async () => {
    await createAddress(ADDRESS);
    const second = await createAddress({ ...ADDRESS, line1: "99 Other Road" });
    expect(h.rows).toHaveLength(2);
    expect(second.isDefault).toBe(false);
  });

  it("another customer's identical address is not a duplicate", async () => {
    await createAddress(ADDRESS);
    h.customerId = "cust-2";
    await createAddress(ADDRESS);
    expect(h.rows).toHaveLength(2);
  });

  it("asking for the existing address to be the default makes it the default — still no copy", async () => {
    await createAddress(ADDRESS); // becomes default
    const other = await createAddress({ ...ADDRESS, line1: "99 Other Road" });
    expect(other.isDefault).toBe(false);
    h.promoteId = other.id;
    const again = await createAddress({ ...ADDRESS, line1: "99 Other Road", isDefault: true });
    expect(h.rows).toHaveLength(2);
    expect(again.id).toBe(other.id);
    expect(h.rows.filter((r) => r.isDefault).map((r) => r.id)).toEqual([other.id]);
  });
});
