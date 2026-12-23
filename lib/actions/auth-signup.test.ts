/**
 * `signup` (lib/actions/auth.ts) and Supabase's throw-away user.
 *
 * When the email is already registered Supabase does NOT say so: it returns a
 * user with a random id and `identities: []` (so the reply doesn't reveal that
 * the email exists). Mirroring that fake id into `customers` left rows no auth
 * account owned. What's asserted: a real new user is mirrored with its own id; the
 * throw-away user is not; and the reply is the same either way.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  inserted: [] as Array<Record<string, unknown>>,
  signUpUser: null as null | { id: string; identities?: unknown[] },
  rateAllowed: true,
  /** Supabase's session user (null = signed out). */
  sessionUser: null as null | Record<string, unknown>,
  /** What successive findCustomerForAuthUser calls answer. */
  lookups: [] as Array<unknown>,
  lookupCalls: 0,
  cookies: {} as Record<string, { value: string; options: Record<string, unknown> }>,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => h.cookies[name],
    set: (name: string, value: string, options: Record<string, unknown>) =>
      void (h.cookies[name] = { value, options }),
  }),
}));

vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoNothing: async () => {
          h.inserted.push(v);
        },
      }),
    }),
  },
  schema: { customers: {}, admins: {} },
}));
vi.mock("@/lib/db/queries/customer-lookup", () => ({
  findCustomerForAuthUser: async () => {
    h.lookupCalls += 1;
    return h.lookups.shift() ?? null;
  },
}));
vi.mock("@/lib/actions/cart", () => ({ mergeGuestCartOnLogin: async () => undefined }));
vi.mock("@/lib/action-error", () => ({ ActionError: class extends Error {} }));
vi.mock("@/lib/security/rate-limit", () => ({
  RATE_LIMITS: { signupByIp: {} },
  getClientIp: async () => "203.0.113.9",
  checkRateLimit: async () => ({ allowed: h.rateAllowed }),
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      signUp: async () => ({ data: { user: h.signUpUser, session: null }, error: null }),
      getUser: async () => ({ data: { user: h.sessionUser } }),
    },
  }),
}));

import { getCurrentCustomer, signup } from "./auth";

const INPUT = { email: "Asha@Example.com", password: "a-long-enough-pass-1", fullName: "Asha Rao" };

beforeEach(() => {
  h.inserted = [];
  h.signUpUser = null;
  h.rateAllowed = true;
  h.sessionUser = null;
  h.lookups = [];
  h.lookupCalls = 0;
  h.cookies = {};
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("signup — mirroring the auth user into customers", () => {
  it("a genuinely new user is mirrored under its OWN id", async () => {
    h.signUpUser = { id: "real-user-id", identities: [{ provider: "email" }] };
    const r = await signup(INPUT);
    expect(r.ok).toBe(true);
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0]).toMatchObject({ id: "real-user-id", email: "asha@example.com", fullName: "Asha Rao" });
  });

  it("an already-registered email (Supabase's throw-away user, identities: []) is NOT mirrored", async () => {
    h.signUpUser = { id: "made-up-random-id", identities: [] };
    const r = await signup(INPUT);
    expect(h.inserted).toEqual([]);
    // …and the reply does not give the fact away: it is the same as for a new user.
    expect(r).toMatchObject({ ok: true, message: "Check your inbox — we've sent you a verification email." });
  });

  it("a user with no `identities` field at all (older response shape) is still mirrored — only an EMPTY list means throw-away", async () => {
    h.signUpUser = { id: "real-user-id" };
    await signup(INPUT);
    expect(h.inserted).toHaveLength(1);
  });
});

describe("getCurrentCustomer", () => {
  const USER = { id: "auth-id", email: "asha@example.com", email_confirmed_at: "2026-01-01", user_metadata: {} };

  it("signed out: null, and nothing is looked up or created", async () => {
    expect(await getCurrentCustomer()).toBeNull();
    expect(h.lookupCalls).toBe(0);
    expect(h.inserted).toEqual([]);
  });

  it("a row that is found (by id, or by the same confirmed email) is returned as it is — nothing is created", async () => {
    h.sessionUser = USER;
    const row = { id: "old-row-id", email: "asha@example.com" };
    h.lookups = [row];
    expect(await getCurrentCustomer()).toBe(row);
    expect(h.inserted).toEqual([]);
    expect(h.lookupCalls).toBe(1);
  });

  it("no row at all: the missing row is created under the auth id (self-heal), then returned", async () => {
    h.sessionUser = USER;
    const created = { id: "auth-id", email: "asha@example.com" };
    h.lookups = [null, created];
    expect(await getCurrentCustomer()).toBe(created);
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0]).toMatchObject({ id: "auth-id", email: "asha@example.com" });
  });
});

describe("signup — where to go once the email is confirmed", () => {
  it("remembers the page they were heading to, for an hour, only for the confirmation link", async () => {
    h.signUpUser = { id: "real-user-id", identities: [{ provider: "email" }] };
    await signup({ ...INPUT, next: "/checkout" });
    expect(h.cookies.aarna_after_confirm).toMatchObject({
      value: "/checkout",
      options: { httpOnly: true, sameSite: "lax", maxAge: 3600, path: "/auth/callback" },
    });
  });

  it("never remembers another website", async () => {
    h.signUpUser = { id: "real-user-id", identities: [{ provider: "email" }] };
    for (const next of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
      await signup({ ...INPUT, next });
      expect(h.cookies.aarna_after_confirm.value).toBe("/account");
    }
  });
});
