/**
 * Unit tests for the parts of lib/db/queries/phone-login.ts that are decisions
 * rather than SQL: which lookup wins, what happens if the verified-numbers table
 * doesn't exist yet, and the order of the statements that move a number. The SQL
 * itself was run against a real database by hand (a session-local temp table).
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  /** One entry per db.execute call: what it should return or throw. */
  script: [] as Array<unknown | Error>,
  executed: [] as string[],
  txExecuted: [] as string[],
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
          h.txExecuted.push(h.renderSql!(q));
          return [];
        },
      });
    },
  },
}));

import { findCustomerIdsByPhone, saveVerifiedPhone } from "./phone-login";

const dialect = new PgDialect();
h.renderSql = (q) => dialect.sqlToQuery(q as Parameters<PgDialect["sqlToQuery"]>[0]).sql;

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const V = "bbbbbbbb-0000-4000-8000-00000000000b";

beforeEach(() => {
  h.script = [];
  h.executed = [];
  h.txExecuted = [];
  h.inTransaction = 0;
});

describe("findCustomerIdsByPhone", () => {
  it("a verified owner wins outright — order history isn't even consulted", async () => {
    h.script = [[{ id: V }]];
    expect(await findCustomerIdsByPhone("9876543210")).toEqual([V]);
    expect(h.executed).toHaveLength(1);
    expect(h.executed[0]).toContain("customer_verified_phones");
  });

  it("no verified owner → falls back to paid-order history", async () => {
    h.script = [[], [{ id: A }]];
    expect(await findCustomerIdsByPhone("9876543210")).toEqual([A]);
    expect(h.executed).toHaveLength(2);
    expect(h.executed[1]).toContain("FROM orders");
  });

  it("if the verified-numbers table doesn't exist yet, order-number sign-in still works", async () => {
    const missing = Object.assign(new Error("Failed query: ..."), { cause: { code: "42P01" } });
    h.script = [missing, [{ id: A }]];
    expect(await findCustomerIdsByPhone("9876543210")).toEqual([A]);
  });

  it("…also when the driver error carries the code directly", async () => {
    const missing = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    h.script = [missing, [{ id: A }]];
    expect(await findCustomerIdsByPhone("9876543210")).toEqual([A]);
  });

  it("any OTHER database error is a real outage and surfaces — it is not silently read as 'no verified number'", async () => {
    const outage = Object.assign(new Error("terminating connection"), { cause: { code: "57P01" } });
    h.script = [outage, [{ id: A }]];
    await expect(findCustomerIdsByPhone("9876543210")).rejects.toBe(outage);
    expect(h.executed).toHaveLength(1);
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
});
