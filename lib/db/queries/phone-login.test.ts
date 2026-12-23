/**
 * Unit tests for the parts of lib/db/queries/phone-login.ts that are decisions
 * rather than SQL: a number belongs ONLY to whoever verified it (never to an
 * order's phone), and the order of the statements that move a number. The SQL
 * itself is run against a real database by hand, not by a committed test.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  /** One entry per db.execute call: what it should return or throw. */
  script: [] as Array<unknown | Error>,
  executed: [] as string[],
  txExecuted: [] as string[],
  /** What the transaction's DELETE hands back: the account the number was taken from. */
  released: [] as unknown[],
  inTransaction: 0,
  renderSql: null as null | ((q: unknown) => string),
}));

vi.mock("@/lib/db", () => ({
  db: {
    execute: async (q: unknown) => {
      h.executed.push(h.renderSql!(q));
      const next = h.script.shift();
      if (next instanceof Error) throw next;
      return next ?? [];
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      h.inTransaction++;
      return fn({
        execute: async (q: unknown) => {
          const text = h.renderSql!(q);
          h.txExecuted.push(text);
          return /DELETE/.test(text) ? h.released : [];
        },
      });
    },
  },
}));

import { findCustomerIdByPhone, saveVerifiedPhone } from "./phone-login";

const dialect = new PgDialect();
h.renderSql = (q) => dialect.sqlToQuery(q as Parameters<PgDialect["sqlToQuery"]>[0]).sql;

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const V = "bbbbbbbb-0000-4000-8000-00000000000b";

beforeEach(() => {
  h.script = [];
  h.executed = [];
  h.txExecuted = [];
  h.released = [];
  h.inTransaction = 0;
});

describe("findCustomerIdByPhone", () => {
  it("returns the customer who verified the number", async () => {
    h.script = [[{ id: V }]];
    expect(await findCustomerIdByPhone("9876543210")).toBe(V);
    expect(h.executed).toHaveLength(1);
    expect(h.executed[0]).toContain("customer_verified_phones");
  });

  it("nobody has verified it → null, and the order history is never consulted (an order's phone proves nothing)", async () => {
    h.script = [[], [{ id: A }]]; // a second result is on offer — it must not be read
    expect(await findCustomerIdByPhone("9876543210")).toBeNull();
    expect(h.executed).toHaveLength(1);
    expect(h.executed[0]).not.toMatch(/orders/i);
  });

  it("a database error surfaces — it is never read as 'nobody owns this number'", async () => {
    const outage = Object.assign(new Error("terminating connection"), { cause: { code: "57P01" } });
    h.script = [outage];
    await expect(findCustomerIdByPhone("9876543210")).rejects.toBe(outage);
  });

  it("even a missing table surfaces (it is created before this code deploys; hiding it would hide a broken deploy)", async () => {
    const missing = Object.assign(new Error("relation does not exist"), { cause: { code: "42P01" } });
    h.script = [missing];
    await expect(findCustomerIdByPhone("9876543210")).rejects.toBe(missing);
  });
});

describe("saveVerifiedPhone", () => {
  it("in ONE transaction: lock the number, release it from any other account, then record it for this one", async () => {
    await saveVerifiedPhone(A, "9876543210");
    expect(h.inTransaction).toBe(1);
    expect(h.executed).toEqual([]); // nothing ran outside the transaction
    expect(h.txExecuted).toHaveLength(3);
    expect(h.txExecuted[0]).toContain("pg_advisory_xact_lock");
    expect(h.txExecuted[1]).toMatch(/DELETE FROM customer_verified_phones/);
    expect(h.txExecuted[1]).toMatch(/customer_id <> /); // never deletes the caller's own row
    expect(h.txExecuted[2]).toMatch(/INSERT INTO customer_verified_phones/);
    expect(h.txExecuted[2]).toMatch(/ON CONFLICT \(customer_id\) DO UPDATE/);
  });

  it("reports the account the number was taken from, so its owner can be told", async () => {
    h.released = [{ email: "old@example.com", full_name: "Asha Rao" }];
    expect(await saveVerifiedPhone(A, "9876543210")).toEqual({ email: "old@example.com", fullName: "Asha Rao" });
  });

  it("reports nobody when the number was free, or already this customer's", async () => {
    expect(await saveVerifiedPhone(A, "9876543210")).toBeNull();
  });
});
