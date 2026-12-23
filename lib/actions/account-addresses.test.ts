/**
 * The address book actions (lib/actions/account.ts): createAddress,
 * updateAddress, deleteAddress, setDefaultAddress.
 *
 * Runs the REAL actions with drizzle's real operators and schema; only the
 * database is a fake. The fake records the SQL of every write (rendered with
 * drizzle's own dialect) and applies it to in-memory rows by its parameters, so
 * a write that forgets to scope itself to the signed-in customer changes the
 * wrong rows and a test fails — it does not pass quietly.
 */
import { PgDialect } from "drizzle-orm/pg-core";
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
  createdAt: Date;
};

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  nextId: 1,
  clock: 0,
  /** Who is signed in. */
  customerId: "cust-1",
  /** Every write, with its rendered WHERE clause and parameters. */
  writes: [] as Array<{ op: string; sql: string; params: unknown[] }>,
  locks: 0,
  /** Make the next INSERT fail (to prove the transaction rolls back). */
  failInsert: false,
}));

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/schema")>("@/lib/db/schema");
  const { PgDialect } = await vi.importActual<typeof import("drizzle-orm/pg-core")>("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const render = (cond: unknown) => dialect.sqlToQuery(cond as Parameters<typeof dialect.sqlToQuery>[0]);

  /** Rows a WHERE clause applies to: `customer_id = $1` → all of that customer's; `id = $1 and customer_id = $2` → that one. */
  const matching = (cond: unknown): Row[] => {
    const { params } = render(cond);
    if (params.length === 1) return h.rows.filter((r) => r.customerId === params[0]);
    if (params.length === 2) return h.rows.filter((r) => r.id === params[0] && r.customerId === params[1]);
    return [];
  };
  const result = (rows: Row[]) =>
    Object.assign(Promise.resolve(rows.map((r) => ({ ...r }))), {
      limit: async (n: number) => rows.slice(0, n).map((r) => ({ ...r })),
      orderBy: () => result([...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())),
    });
  const record = (op: string, cond: unknown) => {
    const q = render(cond);
    h.writes.push({ op, sql: q.sql, params: q.params });
  };

  // Typed loosely on purpose: the fake is handed to the real actions, which only
  // use the chained calls below. `transaction` is typed because it refers to `db`.
  const db: { transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>; [method: string]: unknown } = {
    select: () => ({ from: () => ({ where: (cond: unknown) => result(matching(cond)) }) }),
    update: () => ({
      set: (patch: Partial<Row>) => ({
        where: (cond: unknown) => {
          record("update", cond);
          const hit = matching(cond);
          hit.forEach((r) => Object.assign(r, patch));
          return Object.assign(Promise.resolve(undefined), { returning: async () => hit.map((r) => ({ ...r })) });
        },
      }),
    }),
    delete: () => ({
      where: (cond: unknown) => {
        record("delete", cond);
        const hit = matching(cond);
        h.rows = h.rows.filter((r) => !hit.includes(r));
        return { returning: async () => hit.map((r) => ({ id: r.id, wasDefault: r.isDefault })) };
      },
    }),
    insert: () => ({
      values: (v: Omit<Row, "id" | "createdAt">) => ({
        returning: async () => {
          if (h.failInsert) throw new Error("insert failed");
          const row = { ...v, line2: v.line2 ?? null, id: `addr-${h.nextId++}`, createdAt: new Date(1_700_000_000_000 + h.clock++ * 1000) } as Row;
          h.rows.push(row);
          return [{ ...row }];
        },
      }),
    }),
    execute: async () => {
      h.locks += 1;
      return [];
    },
    // A transaction that restores the rows if the callback throws — like Postgres would.
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const snapshot = h.rows.map((r) => ({ ...r }));
      try {
        return await fn(db);
      } catch (err) {
        h.rows = snapshot;
        throw err;
      }
    },
  };
  return { db, schema: actual };
});
vi.mock("@/lib/actions/auth", () => ({
  getCurrentCustomer: async () => ({ id: h.customerId, email: "asha@example.com" }),
}));
vi.mock("@/lib/whatsapp/notify", () => ({ notifyWhatsApp: async () => undefined, firstNameFromAddress: () => "Asha" }));
vi.mock("@/lib/action-error", () => ({ ActionError: class extends Error {} }));
vi.mock("@/lib/db/postgres-error", () => ({ postgresErrorCode: () => null }));

import { createAddress, deleteAddress, setDefaultAddress, updateAddress } from "./account";

void PgDialect;

const ADDRESS = {
  fullName: "Asha Rao",
  phone: "9876543210",
  line1: "12, 3rd Cross, Indiranagar",
  line2: "Near the park",
  city: "Bengaluru",
  state: "Karnataka",
  pincode: "560038",
};
const OTHER = { ...ADDRESS, line1: "99 Other Road" };

beforeEach(() => {
  h.rows = [];
  h.nextId = 1;
  h.clock = 0;
  h.customerId = "cust-1";
  h.writes = [];
  h.locks = 0;
  h.failInsert = false;
});

describe("createAddress", () => {
  it("saves a new address, and the very first one becomes the default", async () => {
    const created = await createAddress(ADDRESS);
    expect(h.rows).toHaveLength(1);
    expect(created.isDefault).toBe(true);
  });

  it("takes the per-customer lock before it looks, so two quick saves can't both pass the duplicate check", async () => {
    await createAddress(ADDRESS);
    expect(h.locks).toBe(1);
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

  it("a genuinely different address is added, and does not take the default", async () => {
    await createAddress(ADDRESS);
    const second = await createAddress(OTHER);
    expect(h.rows).toHaveLength(2);
    expect(second.isDefault).toBe(false);
  });

  it("another customer's identical address is not a duplicate", async () => {
    await createAddress(ADDRESS);
    h.customerId = "cust-2";
    await createAddress(ADDRESS);
    expect(h.rows).toHaveLength(2);
  });

  it("asking for the existing address to be the default makes it the default — still no copy, and only this customer's rows are touched", async () => {
    await createAddress(ADDRESS); // default
    const other = await createAddress(OTHER);
    const again = await createAddress({ ...OTHER, isDefault: true });
    expect(h.rows).toHaveLength(2);
    expect(again.id).toBe(other.id);
    expect(h.rows.filter((r) => r.isDefault).map((r) => r.id)).toEqual([other.id]);
    const promote = h.writes.find((w) => w.sql.includes('"addresses"."id" = $1'));
    expect(promote?.sql).toContain('"addresses"."customer_id" = $2');
  });

  it("a new address marked default takes the default from the old one", async () => {
    const first = await createAddress(ADDRESS);
    const second = await createAddress({ ...OTHER, isDefault: true });
    expect(second.isDefault).toBe(true);
    expect(h.rows.find((r) => r.id === first.id)?.isDefault).toBe(false);
  });

  it("stores the phone as the bare 10 digits and trims the text fields", async () => {
    const created = await createAddress({ ...ADDRESS, phone: " +91 98765-43210 ", fullName: "  Asha Rao ", city: " Bengaluru " });
    expect(created).toMatchObject({ phone: "9876543210", fullName: "Asha Rao", city: "Bengaluru" });
  });

  it.each([
    ["a phone that isn't a mobile", { phone: "12345" }, /valid 10-digit Indian mobile/],
    ["a blank name", { fullName: "  " }, /Full name is required/],
    ["a short pincode", { pincode: "5600" }, /6-digit PIN code/],
    ["no city", { city: "" }, /City is required/],
  ])("refuses %s — and saves nothing", async (_label, change, message) => {
    await expect(createAddress({ ...ADDRESS, ...change })).rejects.toThrow(message);
    expect(h.rows).toHaveLength(0);
  });

  it("a failed insert does not leave the customer without their default (the unset is rolled back)", async () => {
    await createAddress(ADDRESS); // default
    h.failInsert = true;
    await expect(createAddress({ ...OTHER, isDefault: true })).rejects.toThrow("insert failed");
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].isDefault).toBe(true);
  });
});

describe("updateAddress", () => {
  it("changes the fields given, normalising the phone, and only on this customer's own address", async () => {
    const row = await createAddress(ADDRESS);
    await updateAddress(row.id, { phone: "+91 98765 11111", city: "Mysuru" });
    expect(h.rows[0]).toMatchObject({ phone: "9876511111", city: "Mysuru", fullName: "Asha Rao" });
    const write = h.writes.find((w) => w.op === "update");
    expect(write?.sql).toContain('"addresses"."id" = $1');
    expect(write?.sql).toContain('"addresses"."customer_id" = $2');
  });

  it("refuses a phone that isn't a valid mobile, and changes nothing", async () => {
    const row = await createAddress(ADDRESS);
    await expect(updateAddress(row.id, { phone: "12345" })).rejects.toThrow(/valid 10-digit Indian mobile/);
    expect(h.rows[0].phone).toBe("9876543210");
  });

  it("someone else's address is 'not found' — and untouched", async () => {
    const row = await createAddress(ADDRESS);
    h.customerId = "cust-2";
    await expect(updateAddress(row.id, { city: "Pune" })).rejects.toThrow("Address not found");
    expect(h.rows[0].city).toBe("Bengaluru");
  });
});

describe("deleteAddress", () => {
  it("deleting the default promotes the most recent remaining address, and says which", async () => {
    const first = await createAddress(ADDRESS); // default, oldest
    const second = await createAddress(OTHER);
    const third = await createAddress({ ...OTHER, line1: "7 Third Street" });
    const res = await deleteAddress(first.id);
    expect(res).toEqual({ ok: true, promotedId: third.id });
    expect(h.rows.find((r) => r.id === third.id)?.isDefault).toBe(true);
    expect(h.rows.find((r) => r.id === second.id)?.isDefault).toBe(false);
  });

  it("deleting a non-default address promotes nobody", async () => {
    await createAddress(ADDRESS);
    const second = await createAddress(OTHER);
    expect(await deleteAddress(second.id)).toEqual({ ok: true, promotedId: null });
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].isDefault).toBe(true);
  });

  it("deleting the only address leaves none, and promotes nobody", async () => {
    const only = await createAddress(ADDRESS);
    expect(await deleteAddress(only.id)).toEqual({ ok: true, promotedId: null });
    expect(h.rows).toHaveLength(0);
  });

  it("someone else's address can't be deleted", async () => {
    const row = await createAddress(ADDRESS);
    h.customerId = "cust-2";
    await expect(deleteAddress(row.id)).rejects.toThrow("Address not found");
    expect(h.rows).toHaveLength(1);
  });
});

describe("setDefaultAddress", () => {
  it("makes the chosen address the only default", async () => {
    const first = await createAddress(ADDRESS);
    const second = await createAddress(OTHER);
    await setDefaultAddress(second.id);
    expect(h.rows.find((r) => r.id === first.id)?.isDefault).toBe(false);
    expect(h.rows.find((r) => r.id === second.id)?.isDefault).toBe(true);
  });

  it("someone else's address can't be made default — and the real owner's default is untouched", async () => {
    const mine = await createAddress(ADDRESS);
    h.customerId = "cust-2";
    const theirs = await createAddress(OTHER);
    h.customerId = "cust-1";
    await expect(setDefaultAddress(theirs.id)).rejects.toThrow("Address not found");
    expect(h.rows.find((r) => r.id === mine.id)?.isDefault).toBe(true);
    expect(h.rows.find((r) => r.id === theirs.id)?.isDefault).toBe(true);
  });
});
