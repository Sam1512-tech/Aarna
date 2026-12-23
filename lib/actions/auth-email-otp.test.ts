/**
 * `sendEmailOtp` (lib/actions/auth.ts): signing in must never create an account.
 *
 * Runs the REAL action; Supabase, the rate limiter, the database and the cart
 * are fakes that follow the same contracts. The fake Supabase behaves the way
 * the live project was observed to behave: with account creation off, an email
 * nobody has registered is answered with a 422 `otp_disabled` and nothing is
 * sent. What's asserted is the flag that goes to Supabase and what the person is
 * told — the two things that decide whether a first-time visitor on a sign-in
 * screen quietly gets an account.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  registered: new Set<string>(),
  created: [] as string[],
  sent: [] as string[],
  seenOptions: [] as Array<{ shouldCreateUser?: boolean }>,
  rateAllowed: true,
  /** An error Supabase should answer with regardless of the email (mail hook down, send limit…). */
  forcedError: null as null | { code?: string; message: string },
}));

vi.mock("@/lib/db", () => ({ db: {}, schema: { customers: {}, admins: {} } }));
vi.mock("@/lib/actions/cart", () => ({ mergeGuestCartOnLogin: async () => undefined }));
vi.mock("@/lib/action-error", () => ({ ActionError: class extends Error {} }));
vi.mock("@/lib/security/rate-limit", () => ({
  RATE_LIMITS: { otpByEmail: {}, otpByIp: {}, otpVerifyByEmail: {}, otpVerifyByIp: {} },
  getClientIp: async () => "203.0.113.9",
  checkRateLimit: async () => ({ allowed: h.rateAllowed }),
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      signInWithOtp: async (args: {
        email: string;
        options?: { shouldCreateUser?: boolean };
      }) => {
        h.seenOptions.push(args.options ?? {});
        if (h.forcedError) return { error: h.forcedError };
        const known = h.registered.has(args.email);
        if (!known && args.options?.shouldCreateUser === false) {
          return { error: { code: "otp_disabled", message: "Signups not allowed for otp" } };
        }
        if (!known) h.created.push(args.email); // Supabase makes the account
        h.sent.push(args.email);
        return { error: null };
      },
    },
  }),
}));

import { sendEmailOtp } from "./auth";

beforeEach(() => {
  h.registered = new Set(["asha@example.com"]);
  h.created = [];
  h.sent = [];
  h.seenOptions = [];
  h.rateAllowed = true;
  h.forcedError = null;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("sendEmailOtp — signing in never creates an account", () => {
  it("an email with no account is told so: no code is sent and NO account is created", async () => {
    const res = await sendEmailOtp("new.person@example.com");
    expect(res).toMatchObject({ ok: false, code: "no_account" });
    expect(res.message).toMatch(/create an account/i);
    expect(h.sent).toEqual([]);
    expect(h.created).toEqual([]);
  });

  it("an email that has an account gets its code, and nothing new is created", async () => {
    const res = await sendEmailOtp("asha@example.com");
    expect(res).toMatchObject({ ok: true });
    expect(h.sent).toEqual(["asha@example.com"]);
    expect(h.created).toEqual([]);
  });

  it("asks Supabase NOT to create a user by default, and for anything but exactly createAccount: true", async () => {
    await sendEmailOtp("asha@example.com");
    await sendEmailOtp("asha@example.com", {});
    await sendEmailOtp("asha@example.com", { createAccount: false });
    await sendEmailOtp("asha@example.com", { createAccount: "yes" } as unknown as { createAccount: boolean });
    expect(h.seenOptions).toEqual([
      { shouldCreateUser: false },
      { shouldCreateUser: false },
      { shouldCreateUser: false },
      { shouldCreateUser: false },
    ]);
  });

  it("the email is matched case-insensitively and trimmed, like every other sign-in path", async () => {
    expect(await sendEmailOtp("  Asha@Example.COM ")).toMatchObject({ ok: true });
    expect(h.sent).toEqual(["asha@example.com"]);
  });
});

describe("sendEmailOtp — the Create account screen may create", () => {
  it("with createAccount: true a new email becomes an account and gets its code", async () => {
    const res = await sendEmailOtp("new.person@example.com", { createAccount: true });
    expect(res).toMatchObject({ ok: true });
    expect(h.seenOptions).toEqual([{ shouldCreateUser: true }]);
    expect(h.created).toEqual(["new.person@example.com"]);
    expect(h.sent).toEqual(["new.person@example.com"]);
  });
});

describe("sendEmailOtp — everything else behaves as before", () => {
  it.each([
    ["the mail hook is down", { code: "unexpected_failure", message: "hook returned 404" }],
    ["the project's hourly send limit is reached", { code: "over_email_send_rate_limit", message: "email rate limit exceeded" }],
  ])("when %s nothing was sent — and the person is told so, not to check their inbox", async (_label, error) => {
    h.forcedError = error;
    const result = await sendEmailOtp("asha@example.com");
    expect(result.ok).toBe(false);
    expect(result.code).toBeUndefined();
    expect(result.message).toMatch(/couldn't send the code/i);
  });

  it("asked again within Supabase's minute, the code already sent still works — so carry on to the code step", async () => {
    h.forcedError = {
      code: "over_email_send_rate_limit",
      message: "For security purposes, you can only request this after 43 seconds.",
    };
    expect(await sendEmailOtp("asha@example.com")).toMatchObject({ ok: true });
  });

  it("the no-account answer is only for the sign-in case: with creation on, an otp_disabled error is an ordinary failure", async () => {
    h.forcedError = { code: "otp_disabled", message: "Signups not allowed for otp" };
    const result = await sendEmailOtp("new@example.com", { createAccount: true });
    expect(result).toMatchObject({ ok: false });
    expect(result.code).toBeUndefined();
  });

  it("a rate-limited caller is refused before Supabase is asked anything — so the no-account answer can't be probed faster than the limits allow", async () => {
    h.rateAllowed = false;
    const res = await sendEmailOtp("new.person@example.com");
    expect(res).toMatchObject({ ok: false });
    expect(res.code).toBeUndefined();
    expect(h.seenOptions).toEqual([]);
  });

  it("an invalid address is refused before Supabase is asked anything", async () => {
    expect(await sendEmailOtp("not-an-email")).toMatchObject({ ok: false, message: "Please enter a valid email" });
    expect(h.seenOptions).toEqual([]);
  });
});
