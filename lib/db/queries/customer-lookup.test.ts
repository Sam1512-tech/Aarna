/**
 * findCustomerForAuthUser: the row for a signed-in Supabase user is found by id,
 * or — for a row whose id was never this auth user's — by the same CONFIRMED
 * email. The database is a fake that answers queued results in order, so the
 * test also pins how many queries are made (a hit by id must not go on to a
 * second lookup).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  queue: [] as Array<unknown[]>,
  queries: 0,
}));

vi.mock("@/lib/db", () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => {
      h.queries += 1;
      return h.queue.shift() ?? [];
    },
  };
  return { db: { select: () => chain }, schema: { customers: { id: "id", email: "email" } } };
});

import { findCustomerForAuthUser } from "./customer-lookup";

const AUTH_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const OLD_ID = "bbbbbbbb-0000-4000-8000-000000000002";
const ROW_BY_ID = { id: AUTH_ID, email: "asha@example.com" };
const ROW_BY_EMAIL = { id: OLD_ID, email: "asha@example.com" };

beforeEach(() => {
  h.queue = [];
  h.queries = 0;
});

describe("findCustomerForAuthUser", () => {
  it("returns the row for the auth user's id, without a second lookup", async () => {
    h.queue = [[ROW_BY_ID]];
    const r = await findCustomerForAuthUser({ id: AUTH_ID, email: "asha@example.com", email_confirmed_at: "2026-01-01" });
    expect(r).toBe(ROW_BY_ID);
    expect(h.queries).toBe(1);
  });

  it("no row for the id but one for the same CONFIRMED email: returns that row (its own id kept)", async () => {
    h.queue = [[], [ROW_BY_EMAIL]];
    const r = await findCustomerForAuthUser({ id: AUTH_ID, email: "Asha@Example.com", email_confirmed_at: "2026-01-01" });
    expect(r).toBe(ROW_BY_EMAIL);
    expect(r?.id).toBe(OLD_ID);
    expect(h.queries).toBe(2);
  });

  it("an UNCONFIRMED email never gets another row — and is not even looked up", async () => {
    // Two by-id lookups answer empty; the third answer is a trap that only a (wrong) email lookup would reach.
    h.queue = [[], [], [ROW_BY_EMAIL]];
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: "asha@example.com", email_confirmed_at: null })).toBeNull();
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: "asha@example.com" })).toBeNull();
    expect(h.queries).toBe(2); // the two by-id lookups only
    expect(h.queue).toEqual([[ROW_BY_EMAIL]]); // the trap was never touched
  });

  it("no email on the auth user: nothing to match on", async () => {
    h.queue = [[], [], [ROW_BY_EMAIL]];
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: null, email_confirmed_at: "2026-01-01" })).toBeNull();
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: "   ", email_confirmed_at: "2026-01-01" })).toBeNull();
    expect(h.queries).toBe(2);
    expect(h.queue).toEqual([[ROW_BY_EMAIL]]);
  });

  it("neither by id nor by email: null (the caller then creates the row)", async () => {
    h.queue = [[], []];
    expect(await findCustomerForAuthUser({ id: AUTH_ID, email: "new@example.com", email_confirmed_at: "2026-01-01" })).toBeNull();
    expect(h.queries).toBe(2);
  });
});
