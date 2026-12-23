/**
 * findCustomerForAuthUser: the row for a signed-in Supabase user is found by id,
 * or — for an ORPHANED row whose id was never this auth user's — by the same
 * CONFIRMED email.
 *
 * The database is a fake that answers queued results in order, but it also
 * RECORDS the condition of every query and the test renders it to real SQL with
 * drizzle's own dialect — so the tests pin what is actually asked (which column,
 * lowercased, orphans only, in which order), not just how many queries run.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  queue: [] as Array<unknown[]>,
  conditions: [] as unknown[],
}));

vi.mock("@/lib/db", async () => {
  const actual = await vi.importActual<typeof import("@/lib/db/schema")>("@/lib/db/schema");
  const chain = {
    from: () => chain,
    where: (cond: unknown) => {
      h.conditions.push(cond);
      return chain;
    },
    orderBy: () => chain,
    limit: async () => h.queue.shift() ?? [],
  };
  return { db: { select: () => chain }, schema: actual };
});

import { findCustomerForAuthUser } from "./customer-lookup";

const dialect = new PgDialect();
const sqlOf = (cond: unknown) => dialect.sqlToQuery(cond as Parameters<PgDialect["sqlToQuery"]>[0]);

const AUTH_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const OLD_ID = "bbbbbbbb-0000-4000-8000-000000000002";
const ROW_BY_ID = { id: AUTH_ID, email: "asha@example.com" };
const ROW_BY_EMAIL = { id: OLD_ID, email: "asha@example.com" };
const CONFIRMED = "2026-01-01T00:00:00Z";

beforeEach(() => {
  h.queue = [];
  h.conditions = [];
});

describe("findCustomerForAuthUser — by id", () => {
  it("returns the row for the auth user's id, asking for exactly that id, with no second lookup", async () => {
    h.queue = [[ROW_BY_ID]];
    const r = await findCustomerForAuthUser({ id: AUTH_ID, email: "asha@example.com", email_confirmed_at: CONFIRMED });
    expect(r).toBe(ROW_BY_ID);
    expect(h.conditions).toHaveLength(1);
    const q = sqlOf(h.conditions[0]);
    expect(q.sql).toBe('"customers"."id" = $1');
    expect(q.params).toEqual([AUTH_ID]);
  });
});

describe("findCustomerForAuthUser — the email fallback", () => {
  it("no row for the id but an orphaned row with the same CONFIRMED email: returns that row (its own id kept)", async () => {
    h.queue = [[], [ROW_BY_EMAIL]];
    const r = await findCustomerForAuthUser({ id: AUTH_ID, email: "Asha@Example.com", email_confirmed_at: CONFIRMED });
    expect(r).toBe(ROW_BY_EMAIL);
    expect(r?.id).toBe(OLD_ID);
  });

  it("asks for the id FIRST, then the email — compared lowercased, and only for rows no live auth user owns", async () => {
    h.queue = [[], [ROW_BY_EMAIL]];
    await findCustomerForAuthUser({ id: AUTH_ID, email: "  Asha@Example.COM ", email_confirmed_at: CONFIRMED });
    expect(h.conditions).toHaveLength(2);
    expect(sqlOf(h.conditions[0]).sql).toBe('"customers"."id" = $1');
    const byEmail = sqlOf(h.conditions[1]);
    // The column is lowercased and so is the value we send…
    expect(byEmail.sql).toContain('lower("customers"."email") = $1');
    expect(byEmail.params).toEqual(["asha@example.com"]);
    // …and a row that belongs to a live auth account is never handed to another one.
    expect(byEmail.sql).toMatch(/NOT EXISTS \(SELECT 1 FROM auth\.users au WHERE au\.id = "customers"\."id"\)/);
  });

  it("an UNCONFIRMED email never gets another row — and is not even looked up", async () => {
    // Two by-id lookups answer empty; the third answer is a trap only a (wrong) email lookup would reach.
    h.queue = [[], [], [ROW_BY_EMAIL]];
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: "asha@example.com", email_confirmed_at: null })).toBeNull();
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: "asha@example.com" })).toBeNull();
    expect(h.conditions).toHaveLength(2); // the two by-id lookups only
    expect(h.queue).toEqual([[ROW_BY_EMAIL]]); // the trap was never touched
  });

  it("no email on the auth user: nothing to match on", async () => {
    h.queue = [[], [], [ROW_BY_EMAIL]];
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: null, email_confirmed_at: CONFIRMED })).toBeNull();
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: "   ", email_confirmed_at: CONFIRMED })).toBeNull();
    expect(h.conditions).toHaveLength(2);
    expect(h.queue).toEqual([[ROW_BY_EMAIL]]);
  });

  it("neither by id nor by email: null (the caller then creates the row)", async () => {
    h.queue = [[], []];
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: "new@example.com", email_confirmed_at: CONFIRMED })).toBeNull();
    expect(h.conditions).toHaveLength(2);
  });
});
