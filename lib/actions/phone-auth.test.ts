/**
 * Wiring test for mobile-number login.
 *
 * Runs the REAL `sendPhoneLoginOtp` / `verifyPhoneLoginOtp` with everything
 * outside them — the database, Supabase, MSG91, the rate limiter — replaced by
 * fakes that follow the same contracts. NOTE: the SQL itself (who owns a number,
 * the atomic guess counter, the cooldown lock) is NOT exercised here — it was
 * verified by hand against a real database, not by a committed test. What's
 * asserted is what would really have happened:
 * which SMS went out, which session was minted, and — most of all — the cases
 * where NOTHING must happen.
 *
 * It guards the rules in the header of lib/actions/phone-auth.ts: no SMS and no
 * session for a number that isn't exactly one eligible customer; a code that
 * can't be guessed, reused or replayed; and a session only ever for the
 * customer the number belongs to.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "k".repeat(48);
const CUSTOMER = "c1c1c1c1-0000-4000-8000-000000000001";
const OTHER = "c2c2c2c2-0000-4000-8000-000000000002";
const PHONE = "9876543210";
const EMAIL = "asha@example.com";

const h = vi.hoisted(() => {
  interface CodeRow {
    id: string;
    phone: string;
    hash: string;
    attempts: number;
    consumed: boolean;
    expired: boolean;
  }
  const state = {
    /** phone → customer ids that "own" it (what findCustomerIdsByPhone returns). */
    owners: {} as Record<string, string[]>,
    admins: new Set<string>(),
    /** What the Supabase admin API returns for getUserById. */
    authUser: null as null | Record<string, unknown>,
    authLookupError: null as null | { status: number; message: string },
    generateLink: null as null | Record<string, unknown>,
    /** What verifyOtp on the normal server client returns. */
    verifyOtp: null as null | Record<string, unknown>,
    codes: [] as CodeRow[],
    secondsSinceLast: null as number | null,
    /** Rate-limit keys starting with any of these are refused (each limiter is switched off independently). */
    rateDeny: [] as string[],
    /** Makes the number lookup blow up, like a database outage would. */
    lookupError: null as null | Error,
    smsShouldFail: false,
    /** Simulates a concurrent request redeeming the code between the guess check and the consume. */
    consumeRace: false,
    maxAttempts: 5,
  };
  return {
    state,
    calls: {
      order: [] as string[],
      sms: [] as Array<{ mobile: string; code: string; templateId: string; authKey: string; expiryMinutes: number }>,
      rateKeys: [] as string[],
      generateLink: [] as unknown[],
      verifyOtp: [] as unknown[],
      signOut: 0,
      mergeCart: 0,
    },
    mergeCart: vi.fn(),
  };
});

vi.mock("@/lib/actions/cart", () => ({
  mergeGuestCartOnLogin: async () => {
    h.calls.mergeCart++;
    return h.mergeCart();
  },
}));

vi.mock("@/lib/security/rate-limit", () => ({
  RATE_LIMITS: {
    phoneOtpSendByPhone: "sendByPhone",
    phoneOtpSendByPhoneDaily: "sendByPhoneDaily",
    phoneOtpSendByIp: "sendByIp",
    phoneOtpSendGlobalDaily: "sendGlobalDaily",
    phoneOtpVerifyByPhone: "verifyByPhone",
    phoneOtpVerifyByIp: "verifyByIp",
  },
  getClientIp: async () => "203.0.113.9",
  checkRateLimit: async (key: string) => {
    h.calls.order.push("rate");
    h.calls.rateKeys.push(key);
    return { allowed: !h.state.rateDeny.some((p) => key.startsWith(p)), remaining: 1 };
  },
}));

vi.mock("@/lib/msg91", () => ({
  sendOtpSms: async (input: { mobile: string; code: string; templateId: string; authKey: string; expiryMinutes: number }) => {
    h.calls.order.push("sms");
    if (h.state.smsShouldFail) throw new Error("MSG91 did not accept the SMS (HTTP 200): Template ID not found");
    h.calls.sms.push(input);
  },
}));

vi.mock("@/lib/db/queries/phone-login", () => ({
  findCustomerIdsByPhone: async (phone: string) => {
    h.calls.order.push("lookup");
    if (h.state.lookupError) throw h.state.lookupError;
    return h.state.owners[phone] ?? [];
  },
  isAdminAccount: async (id: string) => h.state.admins.has(id),
  issueLoginCode: async (i: { id: string; phone: string; codeHash: string; cooldownSeconds: number }) => {
    h.calls.order.push("issue");
    if (h.state.secondsSinceLast !== null && h.state.secondsSinceLast < i.cooldownSeconds) return "cooldown" as const;
    for (const c of h.state.codes) if (c.phone === i.phone) c.consumed = true;
    h.state.codes.push({ id: i.id, phone: i.phone, hash: i.codeHash, attempts: 0, consumed: false, expired: false });
    return "issued" as const;
  },
  voidLoginCode: async (id: string) => {
    const c = h.state.codes.find((x) => x.id === id);
    if (c) c.consumed = true;
  },
  claimLoginCodeAttempt: async (phone: string) => {
    h.calls.order.push("claim");
    const open = h.state.codes.filter((c) => c.phone === phone && !c.consumed && !c.expired);
    const newest = open[open.length - 1];
    if (!newest || newest.attempts >= h.state.maxAttempts) return null;
    newest.attempts += 1;
    return { id: newest.id, codeHash: newest.hash };
  },
  consumeLoginCode: async (id: string) => {
    h.calls.order.push("consume");
    if (h.state.consumeRace) return false;
    const c = h.state.codes.find((x) => x.id === id);
    if (!c || c.consumed || c.expired) return false;
    c.consumed = true;
    return true;
  },
}));

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: () => ({
    auth: {
      admin: {
        getUserById: async () => ({
          data: { user: h.state.authUser },
          error: h.state.authLookupError,
        }),
        generateLink: async (params: unknown) => {
          h.calls.generateLink.push(params);
          return h.state.generateLink;
        },
      },
    },
  }),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      verifyOtp: async (params: unknown) => {
        h.calls.verifyOtp.push(params);
        return h.state.verifyOtp;
      },
      signOut: async () => {
        h.calls.signOut++;
        return { error: null };
      },
    },
  }),
}));

import { sendPhoneLoginOtp, verifyPhoneLoginOtp } from "./phone-auth";

let errorLog: ReturnType<typeof vi.spyOn>;

function confirmedUser(over: Record<string, unknown> = {}) {
  return { id: CUSTOMER, email: EMAIL, email_confirmed_at: "2026-01-01T00:00:00Z", banned_until: null, ...over };
}

beforeEach(() => {
  vi.stubEnv("PHONE_LOGIN_ENABLED", "true");
  vi.stubEnv("MSG91_AUTH_KEY", "AUTHKEY");
  vi.stubEnv("MSG91_OTP_TEMPLATE_ID", "TMPL");
  vi.stubEnv("PHONE_OTP_SECRET", SECRET);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://x.supabase.co");

  h.state.owners = { [PHONE]: [CUSTOMER] };
  h.state.admins = new Set();
  h.state.authUser = confirmedUser();
  h.state.authLookupError = null;
  // For a CONFIRMED user Supabase answers a magic-link request with a
  // *recovery*-type token — the code must redeem it with the type it's told.
  h.state.generateLink = {
    data: {
      properties: { hashed_token: "HASHED", verification_type: "recovery" },
      user: { id: CUSTOMER },
    },
    error: null,
  };
  h.state.verifyOtp = { data: { user: { id: CUSTOMER } }, error: null };
  h.state.codes = [];
  h.state.secondsSinceLast = null;
  h.state.rateDeny = [];
  h.state.lookupError = null;
  h.state.smsShouldFail = false;
  h.state.consumeRace = false;
  h.calls.order = [];
  h.calls.sms = [];
  h.calls.rateKeys = [];
  h.calls.generateLink = [];
  h.calls.verifyOtp = [];
  h.calls.signOut = 0;
  h.calls.mergeCart = 0;
  h.mergeCart.mockReset();
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

/** Sends a code and returns the 6 digits "texted" to the phone. */
async function sendAndGetCode(phone = PHONE): Promise<string> {
  const r = await sendPhoneLoginOtp(phone);
  expect(r.ok).toBe(true);
  return h.calls.sms[h.calls.sms.length - 1].code;
}

describe("sendPhoneLoginOtp", () => {
  it("does nothing at all when the feature is switched off", async () => {
    vi.stubEnv("PHONE_LOGIN_ENABLED", "");
    const r = await sendPhoneLoginOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.order).toEqual([]);
  });

  it("does nothing when a credential is missing", async () => {
    vi.stubEnv("MSG91_AUTH_KEY", "");
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.sms).toEqual([]);
  });

  it("rejects a malformed number before touching anything", async () => {
    for (const bad of ["", "12345", "abcdefghij", "5876543210"]) {
      expect(await sendPhoneLoginOtp(bad)).toMatchObject({ ok: false, code: "invalid_phone" });
    }
    expect(h.calls.order).toEqual([]);
  });

  it.each([
    ["per number", `phone-otp:phone:`],
    ["per number per day", `phone-otp-day:phone:`],
    ["per IP", `phone-otp:ip:`],
  ])("refuses when the limit %s is hit — before any lookup or SMS (each limiter on its own)", async (_name, deny) => {
    h.state.rateDeny = [deny];
    const r = await sendPhoneLoginOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "rate_limited" });
    expect(h.calls.order).not.toContain("lookup");
    expect(h.calls.sms).toEqual([]);
  });

  it("counts every send against all three limits, keyed by number, number-per-day and IP", async () => {
    await sendPhoneLoginOtp(PHONE);
    expect(h.calls.rateKeys.slice(0, 3)).toEqual([
      `phone-otp:phone:${PHONE}`,
      `phone-otp-day:phone:${PHONE}`,
      "phone-otp:ip:203.0.113.9",
    ]);
  });

  it("the site-wide daily SMS budget stops sending — no code is created, no SMS goes out", async () => {
    h.state.rateDeny = ["phone-otp-global:"];
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "rate_limited" });
    expect(h.calls.sms).toEqual([]);
    expect(h.state.codes).toEqual([]);
    expect(h.calls.order).not.toContain("issue");
  });

  it("the site-wide budget is only spent on a real send — made-up numbers can't use it up", async () => {
    h.state.owners = {};
    await sendPhoneLoginOtp(PHONE);
    expect(h.calls.rateKeys).not.toContain("phone-otp-global:day");
    h.state.owners = { [PHONE]: [OTHER, CUSTOMER] }; // ambiguous: also no SMS
    await sendPhoneLoginOtp(PHONE);
    expect(h.calls.rateKeys).not.toContain("phone-otp-global:day");
    h.state.owners = { [PHONE]: [CUSTOMER] };
    await sendPhoneLoginOtp(PHONE);
    expect(h.calls.rateKeys).toContain("phone-otp-global:day");
  });

  it("counts a 'no account' attempt against the limits too (so the lookup can't be used to probe numbers)", async () => {
    h.state.owners = {};
    await sendPhoneLoginOtp(PHONE);
    expect(h.calls.rateKeys.length).toBe(3);
    expect(h.calls.order.indexOf("rate")).toBeLessThan(h.calls.order.indexOf("lookup"));
  });

  it("sends NO SMS to a number that matches no customer", async () => {
    h.state.owners = {};
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "no_account" });
    expect(h.calls.sms).toEqual([]);
    expect(h.state.codes).toEqual([]);
  });

  it("sends NO SMS to a number shared by two customers — it never guesses which", async () => {
    h.state.owners = { [PHONE]: [CUSTOMER, OTHER] };
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "ambiguous" });
    expect(h.calls.sms).toEqual([]);
    expect(h.state.codes).toEqual([]);
  });

  it("sends NO SMS for an admin account — and answers exactly like 'no account' so it can't be probed", async () => {
    h.state.admins = new Set([CUSTOMER]);
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "no_account" });
    expect(h.calls.sms).toEqual([]);
  });

  it("sends NO SMS when the account's email was never confirmed", async () => {
    h.state.authUser = confirmedUser({ email_confirmed_at: null });
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "no_account" });
    expect(h.calls.sms).toEqual([]);
  });

  it("sends NO SMS to a banned account (but a ban that has lapsed is fine)", async () => {
    h.state.authUser = confirmedUser({ banned_until: new Date(Date.now() + 3600_000).toISOString() });
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "no_account" });
    expect(h.calls.sms).toEqual([]);

    h.state.authUser = confirmedUser({ banned_until: new Date(Date.now() - 3600_000).toISOString() });
    expect((await sendPhoneLoginOtp(PHONE)).ok).toBe(true);
  });

  it("sends NO SMS when the customer has no auth account (404), and reports a real lookup outage as an error — not as 'not allowed'", async () => {
    h.state.authUser = null;
    h.state.authLookupError = { status: 404, message: "User not found" };
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "no_account" });

    h.state.authLookupError = { status: 500, message: "upstream down" };
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "error" });
    expect(h.calls.sms).toEqual([]);
  });

  it("enforces the resend cooldown — no second code, no second SMS", async () => {
    h.state.secondsSinceLast = 5;
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "cooldown" });
    expect(h.calls.sms).toEqual([]);
    expect(h.state.codes).toEqual([]);
    h.state.secondsSinceLast = 31;
    expect((await sendPhoneLoginOtp(PHONE)).ok).toBe(true);
    expect(h.calls.sms).toHaveLength(1);
  });

  it("happy path: texts ONE 6-digit code to the 10-digit number, stores only a hash, records it before sending", async () => {
    const r = await sendPhoneLoginOtp("+91 98765-43210");
    expect(r).toMatchObject({ ok: true, maskedPhone: "+91 ••••••3210" });

    expect(h.calls.sms).toHaveLength(1);
    const sms = h.calls.sms[0];
    expect(sms).toMatchObject({ mobile: PHONE, templateId: "TMPL", authKey: "AUTHKEY", expiryMinutes: 10 });
    expect(sms.code).toMatch(/^\d{6}$/);

    expect(h.state.codes).toHaveLength(1);
    expect(h.state.codes[0].hash).not.toContain(sms.code);
    // The code is on record BEFORE the SMS goes out.
    expect(h.calls.order.indexOf("issue")).toBeLessThan(h.calls.order.indexOf("sms"));
    // The reply never contains the code.
    expect(JSON.stringify(r)).not.toContain(sms.code);
  });

  it("if the SMS can't be sent, the code is killed and the customer is told so", async () => {
    h.state.smsShouldFail = true;
    const r = await sendPhoneLoginOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "send_failed" });
    expect(h.state.codes).toHaveLength(1); // a code WAS recorded…
    expect(h.state.codes[0].consumed).toBe(true); // …and then killed
    // Logs carry no more than the last 4 digits of the number.
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(PHONE);
    // The vendor's error text goes to the log, not to the customer.
    expect(JSON.stringify(r)).not.toContain("Template ID");
  });

  it("a newer code retires the older one — only the latest SMS works", async () => {
    const first = await sendAndGetCode();
    h.state.secondsSinceLast = null;
    const second = await sendAndGetCode();
    expect(first).not.toBe(second); // (1-in-a-million collision aside)
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code: first })).toMatchObject({ ok: false });
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code: second })).toMatchObject({ ok: true });
  });
});

describe("verifyPhoneLoginOtp", () => {
  it("does nothing when the feature is switched off", async () => {
    vi.stubEnv("PHONE_LOGIN_ENABLED", "");
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code: "123456" })).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.order).toEqual([]);
  });

  it("rejects a code that isn't six digits without spending a guess", async () => {
    await sendAndGetCode();
    for (const bad of ["12345", "1234567", "abcdef", "12 456", ""]) {
      expect((await verifyPhoneLoginOtp({ phone: PHONE, code: bad })).ok).toBe(false);
    }
    expect(h.state.codes[0].attempts).toBe(0);
  });

  it("rate-limits guessing per number and per IP before touching the code", async () => {
    await sendAndGetCode();
    h.calls.order = [];
    h.calls.rateKeys = [];
    h.state.rateDeny = ["phone-otp-verify:"]; // both limiters
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code: "000000" })).toMatchObject({ ok: false, code: "rate_limited" });
    expect(h.calls.rateKeys).toEqual([`phone-otp-verify:phone:${PHONE}`, "phone-otp-verify:ip:203.0.113.9"]);
    expect(h.calls.order).not.toContain("claim");
    expect(h.state.codes[0].attempts).toBe(0);
  });

  it.each([
    ["per number", "phone-otp-verify:phone:"],
    ["per IP", "phone-otp-verify:ip:"],
  ])("refuses guessing when the limit %s alone is hit", async (_name, deny) => {
    await sendAndGetCode();
    h.state.rateDeny = [deny];
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code: "000000" })).toMatchObject({ ok: false, code: "rate_limited" });
    expect(h.state.codes[0].attempts).toBe(0);
  });

  it("with no code outstanding: 'expired', no session", async () => {
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code: "123456" })).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.generateLink).toEqual([]);
  });

  it("an expired code is refused even if it is the right digits", async () => {
    const code = await sendAndGetCode();
    h.state.codes[0].expired = true;
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.verifyOtp).toEqual([]);
  });

  it("a wrong code: no session, and the guess is counted", async () => {
    const code = await sendAndGetCode();
    const wrong = code === "000000" ? "000001" : "000000";
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code: wrong })).toMatchObject({ ok: false, code: "bad_code" });
    expect(h.state.codes[0].attempts).toBe(1);
    expect(h.calls.generateLink).toEqual([]);
    expect(h.calls.verifyOtp).toEqual([]);
  });

  it("after the maximum wrong guesses the code is dead — even the RIGHT code no longer works", async () => {
    const code = await sendAndGetCode();
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) {
      expect(await verifyPhoneLoginOtp({ phone: PHONE, code: wrong })).toMatchObject({ ok: false, code: "bad_code" });
    }
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.verifyOtp).toEqual([]);
  });

  it("a code texted to one number can't be used on another number that has no code of its own", async () => {
    const code = await sendAndGetCode();
    h.state.owners["9123456780"] = [OTHER];
    expect(await verifyPhoneLoginOtp({ phone: "9123456780", code })).toMatchObject({ ok: false, code: "expired" });
  });

  it("a stored code is bound to its number: the same hash filed under a different number never verifies", async () => {
    const code = await sendAndGetCode();
    const stored = h.state.codes[0];
    const OTHER_PHONE = "9123456780";
    h.state.owners[OTHER_PHONE] = [CUSTOMER];
    // Same id, same hash — only the number differs (a mixed-up / tampered row).
    h.state.codes.push({ id: stored.id, phone: OTHER_PHONE, hash: stored.hash, attempts: 0, consumed: false, expired: false });
    expect(await verifyPhoneLoginOtp({ phone: OTHER_PHONE, code })).toMatchObject({ ok: false, code: "bad_code" });
    expect(h.calls.verifyOtp).toEqual([]);
    // …while the genuine pairing still works.
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: true });
  });

  it("the right code signs the matched customer in — using the ACCOUNT's email and the token type Supabase returned", async () => {
    const code = await sendAndGetCode();
    const r = await verifyPhoneLoginOtp({ phone: "+91 98765 43210", code });
    expect(r).toEqual({ ok: true });

    // The email comes from the auth account, never from anything the visitor typed.
    expect(h.calls.generateLink).toEqual([{ type: "magiclink", email: EMAIL }]);
    // …and is redeemed with the type Supabase reported ("recovery"), not a hardcoded one.
    expect(h.calls.verifyOtp).toEqual([{ token_hash: "HASHED", type: "recovery" }]);
    expect(h.calls.mergeCart).toBe(1);
  });

  it("a code works exactly once — replaying it signs nobody in", async () => {
    const code = await sendAndGetCode();
    expect((await verifyPhoneLoginOtp({ phone: PHONE, code })).ok).toBe(true);
    h.calls.verifyOtp = [];
    h.calls.generateLink = [];
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.generateLink).toEqual([]);
    expect(h.calls.verifyOtp).toEqual([]);
  });

  it("if another request redeems the code in the same instant, this one is refused", async () => {
    const code = await sendAndGetCode();
    h.state.consumeRace = true; // the guess check passes, but someone else consumes first
    const r = await verifyPhoneLoginOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.order).toContain("consume"); // proves the consume step is what refused it
    expect(h.calls.generateLink).toEqual([]);
    expect(h.calls.verifyOtp).toEqual([]);
  });

  it("re-checks who owns the number at redeem time: it was unique when the SMS went out, now it's shared → no session", async () => {
    const code = await sendAndGetCode();
    h.state.owners = { [PHONE]: [CUSTOMER, OTHER] };
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "ambiguous" });
    expect(h.calls.generateLink).toEqual([]);
    expect(h.calls.verifyOtp).toEqual([]);
  });

  it("re-checks eligibility at redeem time: the account became an admin / was banned → no session", async () => {
    let code = await sendAndGetCode();
    h.state.admins = new Set([CUSTOMER]);
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "no_account" });
    expect(h.calls.verifyOtp).toEqual([]);

    h.state.admins = new Set();
    h.state.secondsSinceLast = null;
    code = await sendAndGetCode();
    h.state.authUser = confirmedUser({ banned_until: new Date(Date.now() + 3600_000).toISOString() });
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "no_account" });
    expect(h.calls.verifyOtp).toEqual([]);
  });

  it("refuses to sign in if the minted token belongs to a DIFFERENT user than the matched customer", async () => {
    const code = await sendAndGetCode();
    h.state.generateLink = {
      data: { properties: { hashed_token: "HASHED", verification_type: "recovery" }, user: { id: OTHER } },
      error: null,
    };
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "error" });
    expect(h.calls.verifyOtp).toEqual([]); // never even redeemed
  });

  it("if the session that comes back is for the wrong user, it is signed straight back out", async () => {
    const code = await sendAndGetCode();
    h.state.verifyOtp = { data: { user: { id: OTHER } }, error: null };
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "error" });
    expect(h.calls.signOut).toBe(1);
    expect(h.calls.mergeCart).toBe(0);
  });

  it("fails cleanly when Supabase can't mint or redeem the token", async () => {
    let code = await sendAndGetCode();
    h.state.generateLink = { data: { properties: null, user: null }, error: { message: "boom" } };
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "error" });
    expect(h.calls.verifyOtp).toEqual([]);

    h.state.generateLink = {
      data: { properties: { hashed_token: "HASHED", verification_type: "recovery" }, user: { id: CUSTOMER } },
      error: null,
    };
    h.state.secondsSinceLast = null;
    code = await sendAndGetCode();
    h.state.verifyOtp = { data: { user: null }, error: { message: "token expired" } };
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toMatchObject({ ok: false, code: "error" });
    expect(h.calls.mergeCart).toBe(0);
  });

  it("a failing cart merge never blocks the sign-in", async () => {
    const code = await sendAndGetCode();
    h.mergeCart.mockRejectedValue(new Error("cart db down"));
    expect(await verifyPhoneLoginOtp({ phone: PHONE, code })).toEqual({ ok: true });
  });

  it("a database failure is logged WITHOUT the number, email or code hash it was carrying", async () => {
    // Drizzle's real error message is "Failed query: <sql> params: <params>".
    h.state.lookupError = new Error(`Failed query: select ... params: ${PHONE},${EMAIL},deadbeefhash`);
    expect(await sendPhoneLoginOtp(PHONE)).toMatchObject({ ok: false, code: "error" });
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).not.toContain(PHONE);
    expect(logged).not.toContain(EMAIL);
    expect(logged).not.toContain("deadbeefhash");
    expect(logged).toContain("phone-login"); // …but it IS logged
  });

  it("an unexpected crash is reported as a generic error, never thrown at the page", async () => {
    const code = await sendAndGetCode();
    h.state.generateLink = null; // makes the fake blow up
    const r = await verifyPhoneLoginOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: false });
  });
});
