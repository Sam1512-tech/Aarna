/**
 * Wiring test for "add my mobile number to my account".
 *
 * Runs the REAL `sendPhoneLinkOtp` / `verifyPhoneLinkOtp` / `removeLinkedPhone`
 * with everything outside them — the database, Supabase, MSG91, the rate
 * limiter — replaced by fakes that follow the same contracts (the SQL itself
 * was checked against a real database by hand, not here). What's asserted is
 * what would really have happened: which SMS went out, which number got saved
 * for WHICH account, and — most of all — the cases where NOTHING must happen.
 *
 * It guards the rules in the header of lib/actions/phone-link.ts: only a
 * signed-in, confirmed, enabled, non-admin customer; a code that is bound to its
 * purpose and its account (a sign-in code can't be typed here, one account's
 * code is useless to another); the extra per-account and site-wide limits; the
 * shared per-number / per-IP ones; and that proving a number moves it to the
 * account that proved it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashOtpCode, linkPurpose } from "@/lib/auth/phone";

const SECRET = "k".repeat(48);
const ME = "c1c1c1c1-0000-4000-8000-000000000001";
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
  }
  const state = {
    /** The signed-in Supabase user (null = signed out). */
    user: null as null | Record<string, unknown>,
    /** What getCurrentCustomer returns. */
    customer: null as null | { id: string; email?: string },
    admins: new Set<string>(),
    /** phone → the customer that has VERIFIED it. */
    verified: {} as Record<string, string>,
    codes: [] as CodeRow[],
    secondsSinceLast: null as number | null,
    rateDeny: [] as string[],
    smsShouldFail: false,
    smsError: null as null | Error,
    consumeRace: false,
    dbError: null as null | Error,
    maxAttempts: 5,
  };
  return {
    state,
    calls: {
      order: [] as string[],
      sms: [] as Array<{ mobile: string; code: string }>,
      rateKeys: [] as string[],
      saved: [] as Array<{ customerId: string; phone: string }>,
      removed: [] as string[],
      /** Every call to notifyPhoneMoved — `previous` is who the number was taken from (null = nobody). */
      notified: [] as Array<{ previous: unknown; phone: string }>,
    },
  };
});

vi.mock("@/lib/security/rate-limit", () => ({
  RATE_LIMITS: {
    phoneOtpSendByPhone: "sendByPhone",
    phoneOtpSendByPhoneDaily: "sendByPhoneDaily",
    phoneOtpSendByIp: "sendByIp",
    phoneOtpSendByIpDaily: "sendByIpDaily",
    phoneOtpSendGlobalDaily: "sendGlobalDaily",
    phoneOtpVerifyByPhone: "verifyByPhone",
    phoneOtpVerifyByIp: "verifyByIp",
    phoneLinkSendByCustomerDaily: "linkByCustomerDaily",
    phoneLinkSendGlobalDaily: "linkGlobalDaily",
  },
  getClientIp: async () => "203.0.113.9",
  checkRateLimit: async (key: string) => {
    h.calls.order.push("rate");
    h.calls.rateKeys.push(key);
    return { allowed: !h.state.rateDeny.some((p) => key.startsWith(p)), remaining: 1 };
  },
}));

vi.mock("@/lib/msg91", () => ({
  sendOtpSms: async (input: { mobile: string; code: string }) => {
    h.calls.order.push("sms");
    if (h.state.smsShouldFail) throw h.state.smsError ?? new Error("MSG91 did not accept the SMS");
    h.calls.sms.push(input);
  },
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.state.user } }) },
  }),
}));

vi.mock("@/lib/actions/auth", () => ({
  getCurrentCustomer: async () => h.state.customer,
}));

vi.mock("@/lib/auth/phone-moved", () => ({
  notifyPhoneMoved: (previous: unknown, phone: string) => void h.calls.notified.push({ previous, phone }),
}));

vi.mock("@/lib/db/queries/phone-login", () => ({
  isAdminAccount: async (id: string) => h.state.admins.has(id),
  // Same contract as the real transaction: the code is used up and the number
  // saved together, or neither. The number moves to the proving account, and an
  // account holds one number.
  redeemCodeAndSavePhone: async (codeId: string, customerId: string, phone: string) => {
    h.calls.order.push("redeem");
    const c = h.state.codes.find((x) => x.id === codeId);
    if (!c || c.consumed || h.state.consumeRace) return "used" as const;
    if (h.state.dbError) throw h.state.dbError;
    c.consumed = true;
    const before = h.state.verified[phone];
    for (const [p, owner] of Object.entries(h.state.verified)) {
      if (owner === customerId) delete h.state.verified[p];
    }
    h.state.verified[phone] = customerId;
    h.calls.saved.push({ customerId, phone });
    return {
      previous: before && before !== customerId ? { email: `${before}@example.com`, fullName: null } : null,
    };
  },
  removeVerifiedPhone: async (customerId: string) => {
    h.calls.removed.push(customerId);
    return true;
  },
  issueLoginCode: async (i: { id: string; phone: string; codeHash: string; cooldownSeconds: number }) => {
    h.calls.order.push("issue");
    if (h.state.dbError) throw h.state.dbError;
    if (h.state.secondsSinceLast !== null && h.state.secondsSinceLast < i.cooldownSeconds) return "cooldown" as const;
    for (const c of h.state.codes) if (c.phone === i.phone) c.consumed = true;
    h.state.codes.push({ id: i.id, phone: i.phone, hash: i.codeHash, attempts: 0, consumed: false });
    return "issued" as const;
  },
  voidLoginCode: async (id: string) => {
    const c = h.state.codes.find((x) => x.id === id);
    if (c) c.consumed = true;
  },
  claimLoginCodeAttempt: async (phone: string) => {
    h.calls.order.push("claim");
    const open = h.state.codes.filter((c) => c.phone === phone && !c.consumed);
    const newest = open[open.length - 1];
    if (!newest || newest.attempts >= h.state.maxAttempts) return null;
    newest.attempts += 1;
    return { id: newest.id, codeHash: newest.hash };
  },
}));

import { removeLinkedPhone, sendPhoneLinkOtp, verifyPhoneLinkOtp } from "./phone-link";

let errorLog: ReturnType<typeof vi.spyOn>;

function signInAs(id: string, over: Record<string, unknown> = {}) {
  h.state.user = { id, email: EMAIL, email_confirmed_at: "2026-01-01T00:00:00Z", ...over };
  h.state.customer = { id };
}

beforeEach(() => {
  vi.stubEnv("PHONE_LOGIN_ENABLED", "true");
  vi.stubEnv("MSG91_AUTH_KEY", "AUTHKEY");
  vi.stubEnv("MSG91_OTP_TEMPLATE_ID", "TMPL");
  vi.stubEnv("PHONE_OTP_SECRET", SECRET);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://x.supabase.co");

  signInAs(ME);
  h.state.admins = new Set();
  h.state.verified = {};
  h.state.codes = [];
  h.state.secondsSinceLast = null;
  h.state.rateDeny = [];
  h.state.smsShouldFail = false;
  h.state.smsError = null;
  h.state.consumeRace = false;
  h.state.dbError = null;
  h.calls.order = [];
  h.calls.sms = [];
  h.calls.rateKeys = [];
  h.calls.saved = [];
  h.calls.removed = [];
  h.calls.notified = [];
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

async function sendAndGetCode(phone = PHONE): Promise<string> {
  const r = await sendPhoneLinkOtp(phone);
  expect(r.ok).toBe(true);
  return h.calls.sms[h.calls.sms.length - 1].code;
}

describe("sendPhoneLinkOtp", () => {
  it("does nothing at all when the feature is switched off", async () => {
    vi.stubEnv("PHONE_LOGIN_ENABLED", "");
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.order).toEqual([]);
  });

  it("rejects a malformed number before touching anything", async () => {
    for (const bad of ["12345", "5876543210", "98765 4321", "", "abc"]) {
      const r = await sendPhoneLinkOtp(bad);
      expect(r).toMatchObject({ ok: false, code: "invalid_phone" });
    }
    expect(h.calls.order).toEqual([]);
  });

  it("signed out: no SMS, no limits spent, no lookups", async () => {
    h.state.user = null;
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "not_signed_in" });
    expect(h.calls.order).toEqual([]);
  });

  it("an account whose email was never confirmed can't add a number", async () => {
    signInAs(ME, { email_confirmed_at: null });
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r.ok).toBe(false);
    expect(h.calls.sms).toEqual([]);
    expect(h.calls.order).not.toContain("issue");
  });

  it("an admin account can't add a number — admins keep email / Google", async () => {
    h.state.admins.add(ME);
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "unavailable", message: "Mobile sign-in isn't available for this account." });
    expect(h.calls.sms).toEqual([]);
    expect(h.calls.order).not.toContain("issue");
  });

  it("a banned account can't add a number (a ban that has lapsed is fine)", async () => {
    signInAs(ME, { banned_until: new Date(Date.now() + 3_600_000).toISOString() });
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r.ok).toBe(false);
    expect(h.calls.sms).toEqual([]);
    signInAs(ME, { banned_until: new Date(Date.now() - 3_600_000).toISOString() });
    expect((await sendPhoneLinkOtp(PHONE)).ok).toBe(true);
  });

  it("a session whose customer row doesn't match the auth user is treated as signed out", async () => {
    h.state.customer = { id: OTHER };
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "not_signed_in" });
    expect(h.calls.sms).toEqual([]);
  });

  it("a row with a DIFFERENT id but the SAME confirmed email (an account whose record id was never its sign-in id) is signed in, but can't use mobile sign-in: told so plainly, no SMS sent, nothing saved", async () => {
    h.state.customer = { id: OTHER, email: EMAIL };
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "unavailable", message: "Mobile sign-in isn't available for this account." });
    expect(h.calls.sms).toEqual([]);
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.order).not.toContain("issue");
  });

  it("…the same refusal applies to confirming a code and to removing a number", async () => {
    h.state.customer = { id: OTHER, email: EMAIL };
    expect(await verifyPhoneLinkOtp({ phone: PHONE, code: "123456" })).toMatchObject({ ok: false, code: "unavailable" });
    expect(await removeLinkedPhone()).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.removed).toEqual([]);
  });

  it("…but a row with a different id AND a different email is someone else's: signed out", async () => {
    h.state.customer = { id: OTHER, email: "someone.else@example.com" };
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "not_signed_in" });
    expect(h.calls.sms).toEqual([]);
  });

  it("counts against the per-account daily cap AND the per-number / per-IP caps shared with sign-in", async () => {
    await sendPhoneLinkOtp(PHONE);
    expect(h.calls.rateKeys).toEqual(
      expect.arrayContaining([
        `phone-link:customer:${ME}`,
        `phone-otp:phone:${PHONE}`,
        `phone-otp-day:phone:${PHONE}`,
        "phone-otp:ip:203.0.113.9",
        "phone-otp-day:ip:203.0.113.9",
        "phone-link-global:day",
      ]),
    );
  });

  it("uses its OWN site-wide budget — never the sign-in one", async () => {
    await sendPhoneLinkOtp(PHONE);
    expect(h.calls.rateKeys).not.toContain("phone-otp-global:day");
  });

  it("each cap stops the send on its own — no code is created and no SMS goes out", async () => {
    for (const denied of [
      `phone-link:customer:${ME}`,
      "phone-otp:phone:",
      "phone-otp-day:phone:",
      "phone-otp:ip:",
      "phone-otp-day:ip:",
      "phone-link-global:day",
    ]) {
      h.state.rateDeny = [denied];
      h.calls.order = [];
      h.calls.sms = [];
      const r = await sendPhoneLinkOtp(PHONE);
      expect(r, denied).toMatchObject({ ok: false, code: "rate_limited" });
      expect(h.calls.sms, denied).toEqual([]);
      expect(h.calls.order, denied).not.toContain("issue");
    }
  });

  it("texts a number another account has verified too — proving it moves it, so nothing is refused up front", async () => {
    h.state.verified[PHONE] = OTHER;
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r.ok).toBe(true);
    expect(h.calls.sms).toHaveLength(1);
  });

  it("enforces the resend cooldown — no second SMS", async () => {
    await sendPhoneLinkOtp(PHONE);
    h.state.secondsSinceLast = 5;
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "cooldown" });
    expect(h.calls.sms).toHaveLength(1);
  });

  it("happy path: ONE 6-digit code texted to the 10-digit number, recorded (as a link-purpose hash) before it is sent", async () => {
    const r = await sendPhoneLinkOtp("+91 98765-43210");
    expect(r).toMatchObject({ ok: true, maskedPhone: "+91 ••••••3210" });
    expect(h.calls.sms).toHaveLength(1);
    const { mobile, code } = h.calls.sms[0];
    expect(mobile).toBe(PHONE);
    expect(code).toMatch(/^\d{6}$/);
    expect(h.calls.order.indexOf("issue")).toBeLessThan(h.calls.order.indexOf("sms"));

    const stored = h.state.codes[0];
    expect(stored.hash).toBe(hashOtpCode(SECRET, stored.id, PHONE, code, linkPurpose(ME)));
    // …and it is NOT the hash a sign-in code would have, nor the plain code.
    expect(stored.hash).not.toBe(hashOtpCode(SECRET, stored.id, PHONE, code));
    expect(stored.hash).not.toContain(code);
  });

  it("if the SMS can't be sent, the code is killed and the person is told", async () => {
    h.state.smsShouldFail = true;
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "send_failed" });
    expect(h.state.codes[0].consumed).toBe(true);
  });

  it("logs MSG91's own refusal reason (so go-live problems are diagnosable) — never the code or the number", async () => {
    h.state.smsShouldFail = true;
    h.state.smsError = Object.assign(new Error(`MSG91 did not accept the SMS (HTTP 200): Template ID not found for 91${PHONE}`), {
      name: "Msg91Error",
    });
    await sendPhoneLinkOtp(PHONE);
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain("Template ID not found");
    expect(logged).not.toContain(PHONE);
  });

  it("an unexpected crash is reported as a generic error, never thrown, and the log carries no number", async () => {
    h.state.dbError = Object.assign(new Error(`Failed query: ... params: ${PHONE}`), { code: "XX000" });
    const r = await sendPhoneLinkOtp(PHONE);
    expect(r).toMatchObject({ ok: false, code: "error" });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(PHONE);
  });
});

describe("verifyPhoneLinkOtp", () => {
  it("does nothing when the feature is switched off", async () => {
    vi.stubEnv("PHONE_LOGIN_ENABLED", "");
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code: "123456" });
    expect(r).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.order).toEqual([]);
  });

  it("rejects a code that isn't six digits without spending a guess", async () => {
    for (const bad of ["12345", "1234567", "12345a", ""]) {
      const r = await verifyPhoneLinkOtp({ phone: PHONE, code: bad });
      expect(r).toMatchObject({ ok: false, code: "bad_code" });
    }
    expect(h.calls.order).not.toContain("claim");
  });

  it("signed out: nobody's guess is spent and nothing is saved", async () => {
    const code = await sendAndGetCode();
    h.state.user = null;
    h.calls.order = [];
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: false, code: "not_signed_in" });
    expect(h.calls.order).not.toContain("claim");
    expect(h.calls.saved).toEqual([]);
  });

  it("the right code saves the number for the SIGNED-IN account — and only that", async () => {
    const code = await sendAndGetCode();
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: true, maskedPhone: "+91 ••••••3210" });
    expect(h.calls.saved).toEqual([{ customerId: ME, phone: PHONE }]);
  });

  it("rate-limits guessing per number and per IP before touching the code", async () => {
    const code = await sendAndGetCode();
    for (const denied of ["phone-otp-verify:phone:", "phone-otp-verify:ip:"]) {
      h.state.rateDeny = [denied];
      h.calls.order = [];
      const r = await verifyPhoneLinkOtp({ phone: PHONE, code });
      expect(r, denied).toMatchObject({ ok: false, code: "rate_limited" });
      expect(h.calls.order, denied).not.toContain("claim");
    }
    expect(h.calls.saved).toEqual([]);
  });

  it("a wrong code saves nothing and the guess is counted", async () => {
    const code = await sendAndGetCode();
    const wrong = code === "000000" ? "000001" : "000000";
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code: wrong });
    expect(r).toMatchObject({ ok: false, code: "bad_code" });
    expect(h.state.codes[0].attempts).toBe(1);
    expect(h.calls.saved).toEqual([]);
  });

  it("after the maximum wrong guesses the code is dead — even the RIGHT code no longer works", async () => {
    const code = await sendAndGetCode();
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) await verifyPhoneLinkOtp({ phone: PHONE, code: wrong });
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.saved).toEqual([]);
  });

  it("with no code outstanding: 'expired', nothing saved", async () => {
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code: "123456" });
    expect(r).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.saved).toEqual([]);
  });

  it("a SIGN-IN code can't be used to add a number (the purpose is part of the hash)", async () => {
    // A code a normal sign-in request would have created for this number.
    h.state.codes.push({
      id: "sign-in-code-1",
      phone: PHONE,
      hash: hashOtpCode(SECRET, "sign-in-code-1", PHONE, "424242"),
      attempts: 0,
      consumed: false,
    });
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code: "424242" });
    expect(r).toMatchObject({ ok: false, code: "bad_code" });
    expect(h.calls.saved).toEqual([]);
  });

  it("a code sent for one account is useless to a different signed-in account", async () => {
    const code = await sendAndGetCode(); // sent while signed in as ME
    signInAs(OTHER);
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: false, code: "bad_code" });
    expect(h.calls.saved).toEqual([]);
  });

  it("a code works exactly once — replaying it saves nothing more", async () => {
    const code = await sendAndGetCode();
    expect((await verifyPhoneLinkOtp({ phone: PHONE, code })).ok).toBe(true);
    const again = await verifyPhoneLinkOtp({ phone: PHONE, code });
    expect(again).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.saved).toHaveLength(1);
  });

  it("if another request redeems the code in the same instant, this one is refused", async () => {
    const code = await sendAndGetCode();
    h.state.consumeRace = true;
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: false, code: "expired" });
    expect(h.calls.saved).toEqual([]);
  });

  it("proving a number that another account had verified MOVES it — the previous account loses it", async () => {
    const code = await sendAndGetCode();
    h.state.verified[PHONE] = OTHER;
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: true });
    expect(h.state.verified[PHONE]).toBe(ME);
    expect(h.calls.saved).toEqual([{ customerId: ME, phone: PHONE }]);
    // ...and that account's owner is told.
    expect(h.calls.notified).toEqual([{ previous: { email: `${OTHER}@example.com`, fullName: null }, phone: PHONE }]);
  });

  it("a wrong code moves nothing and emails nobody", async () => {
    const code = await sendAndGetCode();
    h.state.verified[PHONE] = OTHER;
    const wrong = code === "000000" ? "111111" : "000000";
    expect(await verifyPhoneLinkOtp({ phone: PHONE, code: wrong })).toMatchObject({ ok: false, code: "bad_code" });
    expect(h.state.verified[PHONE]).toBe(OTHER);
    expect(h.calls.notified).toEqual([]);
  });

  it("a database failure is logged WITHOUT the number it was carrying", async () => {
    const code = await sendAndGetCode();
    h.state.dbError = Object.assign(new Error(`Failed query: ... params: ${PHONE}`), { code: "57P01" });
    const r = await verifyPhoneLinkOtp({ phone: PHONE, code });
    expect(r).toMatchObject({ ok: false, code: "error" });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(PHONE);
  });

  it("if saving fails, the same code still works on the next try", async () => {
    const code = await sendAndGetCode();
    h.state.dbError = new Error("connection dropped");
    expect((await verifyPhoneLinkOtp({ phone: PHONE, code })).ok).toBe(false);
    h.state.dbError = null;
    expect((await verifyPhoneLinkOtp({ phone: PHONE, code })).ok).toBe(true);
    expect(h.calls.saved).toEqual([{ customerId: ME, phone: PHONE }]);
  });
});

describe("removeLinkedPhone", () => {
  it("does nothing when the feature is switched off", async () => {
    vi.stubEnv("PHONE_LOGIN_ENABLED", "");
    const r = await removeLinkedPhone();
    expect(r).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.removed).toEqual([]);
    expect(h.calls.order).toEqual([]);
  });

  it("removes the signed-in account's number — and only that account's", async () => {
    const r = await removeLinkedPhone();
    expect(r.ok).toBe(true);
    expect(h.calls.removed).toEqual([ME]);
  });

  it("signed out: removes nothing", async () => {
    h.state.user = null;
    const r = await removeLinkedPhone();
    expect(r).toMatchObject({ ok: false, code: "not_signed_in" });
    expect(h.calls.removed).toEqual([]);
  });

  it("an admin account removes nothing (and can't have added anything)", async () => {
    h.state.admins.add(ME);
    const r = await removeLinkedPhone();
    expect(r.ok).toBe(false);
    expect(h.calls.removed).toEqual([]);
  });
});
