/**
 * Wiring test for the second half of first-time mobile sign-in
 * (lib/actions/phone-email-link.ts): the email step that ties a proven number to
 * an account.
 *
 * Runs the REAL actions and the REAL proof-cookie code; the email sign-in
 * (lib/actions/auth.ts), the database and the cookie jar are fakes that follow
 * the same contracts. What's asserted is what would really have happened — most
 * importantly the cases where NOTHING may happen: no proof → no email code is
 * sent or checked; a wrong email code → the number is not linked and the proof
 * isn't spent; and the number that gets linked is only ever the one in the
 * signed cookie, never anything the browser sends.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_PROOF_COOKIE, signPhoneProof } from "@/lib/auth/phone-proof";

const SECRET = "k".repeat(48);
const PHONE = "9876543210";
const CUSTOMER = "c1c1c1c1-0000-4000-8000-000000000001";
const EMAIL = "asha@example.com";

const h = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  order: [] as string[],
  state: {
    sendResult: { ok: true, message: "Check your inbox" } as {
      ok: boolean;
      message?: string;
      code?: "no_account";
    },
    /** What verifyEmailOtp answers — the account whose email code was just verified. */
    verifyResult: { ok: true, userId: "c1c1c1c1-0000-4000-8000-000000000001", email: "asha@example.com" } as {
      ok: boolean;
      message?: string;
      userId?: string;
      email?: string;
    },
    verifyThrows: false,
    /** Who the browser's session cookies say is signed in — which must NEVER be used to pick the account. */
    sessionCustomer: { id: "d9d9d9d9-0000-4000-8000-000000000009", email: "someone-else@example.com" } as null | { id: string; email: string },
    admins: new Set<string>(),
    saveThrows: false,
    /** Who saveVerifiedPhone says the number was taken from. */
    previousOwner: null as null | { email: string; fullName: string | null },
  },
  calls: {
    sendEmailOtp: [] as string[],
    /** The `options` argument of each sendEmailOtp call, in order. */
    sendEmailOtpOptions: [] as Array<{ createAccount?: boolean } | undefined>,
    verifyEmailOtp: [] as Array<{ email: string; code: string; fullName?: string }>,
    saved: [] as Array<{ customerId: string; phone: string }>,
    notified: [] as Array<{ previous: unknown; phone: string }>,
  },
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (h.jar.has(name) ? { name, value: h.jar.get(name)! } : undefined),
    set: (name: string, value: string) => void h.jar.set(name, value),
    delete: (name: string) => void h.jar.delete(name),
  }),
}));

vi.mock("@/lib/actions/auth", () => ({
  sendEmailOtp: async (email: string, options?: { createAccount?: boolean }) => {
    h.order.push("sendEmailOtp");
    h.calls.sendEmailOtp.push(email);
    h.calls.sendEmailOtpOptions.push(options);
    return h.state.sendResult;
  },
  verifyEmailOtp: async (input: { email: string; code: string; fullName?: string }) => {
    h.order.push("verifyEmailOtp");
    if (h.state.verifyThrows) throw new Error(`boom for ${input.email}`);
    h.calls.verifyEmailOtp.push(input);
    return h.state.verifyResult;
  },
  // If the code ever asks "who is signed in?" it gets a DIFFERENT account — a test below
  // would then see the number linked to the wrong one.
  getCurrentCustomer: async () => {
    h.order.push("getCurrentCustomer");
    return h.state.sessionCustomer;
  },
}));

vi.mock("@/lib/db/queries/phone-login", () => ({
  isAdminAccount: async (id: string) => h.state.admins.has(id),
  saveVerifiedPhone: async (customerId: string, phone: string) => {
    h.order.push("save");
    if (h.state.saveThrows) throw new Error(`Failed query: insert ... params: ${customerId},${phone}`);
    h.calls.saved.push({ customerId, phone });
    return h.state.previousOwner;
  },
}));

vi.mock("@/lib/auth/phone-moved", () => ({
  notifyPhoneMoved: (previous: unknown, phone: string) => void h.calls.notified.push({ previous, phone }),
}));

import { sendEmailCodeForPhone, verifyEmailAndLinkPhone } from "./phone-email-link";

let errorLog: ReturnType<typeof vi.spyOn>;

/** The browser holds a fresh proof for `phone`. */
function holdProof(phone = PHONE, secret = SECRET, at = Date.now()) {
  h.jar.set(PHONE_PROOF_COOKIE, signPhoneProof(secret, phone, at));
}

beforeEach(() => {
  vi.stubEnv("PHONE_LOGIN_ENABLED", "true");
  vi.stubEnv("MSG91_AUTH_KEY", "AUTHKEY");
  vi.stubEnv("MSG91_OTP_TEMPLATE_ID", "TMPL");
  vi.stubEnv("PHONE_OTP_SECRET", SECRET);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://x.supabase.co");

  h.jar.clear();
  h.order = [];
  h.state.sendResult = { ok: true, message: "Check your inbox" };
  h.state.verifyResult = { ok: true, userId: CUSTOMER, email: EMAIL };
  h.state.verifyThrows = false;
  h.state.admins = new Set();
  h.state.saveThrows = false;
  h.calls.sendEmailOtp = [];
  h.calls.sendEmailOtpOptions = [];
  h.calls.verifyEmailOtp = [];
  h.calls.saved = [];
  h.calls.notified = [];
  h.state.previousOwner = null;
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("sendEmailCodeForPhone", () => {
  it("does nothing at all when the feature is switched off", async () => {
    vi.stubEnv("PHONE_LOGIN_ENABLED", "");
    holdProof();
    expect(await sendEmailCodeForPhone(EMAIL)).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.sendEmailOtp).toEqual([]);
  });

  it("without a proven number it sends NO email — so the endpoint can't be used as a free email-code sender", async () => {
    expect(await sendEmailCodeForPhone(EMAIL)).toMatchObject({ ok: false, code: "proof_expired" });
    expect(h.calls.sendEmailOtp).toEqual([]);
  });

  it.each([
    ["expired", () => holdProof(PHONE, SECRET, Date.now() - 11 * 60_000)],
    ["signed with another secret", () => holdProof(PHONE, "z".repeat(48))],
    ["tampered with", () => h.jar.set(PHONE_PROOF_COOKIE, signPhoneProof(SECRET, PHONE).replace(PHONE, "9123456780"))],
    ["garbage", () => h.jar.set(PHONE_PROOF_COOKIE, "not-a-proof")],
  ])("a proof that is %s is refused", async (_n, setUp) => {
    setUp();
    expect(await sendEmailCodeForPhone(EMAIL)).toMatchObject({ ok: false, code: "proof_expired" });
    expect(h.calls.sendEmailOtp).toEqual([]);
  });

  it("with a valid proof it sends the ordinary email sign-in code to the typed address", async () => {
    holdProof();
    expect(await sendEmailCodeForPhone("Asha@Example.com")).toMatchObject({ ok: true });
    expect(h.calls.sendEmailOtp).toEqual(["Asha@Example.com"]); // normalising is sendEmailOtp's job
  });

  it("does not spend the proof — the person may still need to fix a typo and resend", async () => {
    holdProof();
    await sendEmailCodeForPhone(EMAIL);
    expect(h.jar.has(PHONE_PROOF_COOKIE)).toBe(true);
  });

  it("SIGN-IN mode never asks for an account to be created — that is the default, and anything but exactly \"signup\" means the same", async () => {
    holdProof();
    await sendEmailCodeForPhone(EMAIL);
    await sendEmailCodeForPhone(EMAIL, "signin");
    // A hand-made request with some other value must not switch creation on.
    await sendEmailCodeForPhone(EMAIL, "SIGNUP" as unknown as "signup");
    await sendEmailCodeForPhone(EMAIL, { createAccount: true } as unknown as "signup");
    expect(h.calls.sendEmailOtpOptions).toEqual([
      { createAccount: false },
      { createAccount: false },
      { createAccount: false },
      { createAccount: false },
    ]);
  });

  it("only the Create account screen's \"signup\" mode lets a new email become an account", async () => {
    holdProof();
    await sendEmailCodeForPhone(EMAIL, "signup");
    expect(h.calls.sendEmailOtpOptions).toEqual([{ createAccount: true }]);
  });

  it("an email with no account is reported as no_account (so the screen can offer Create account), and the proof is kept", async () => {
    holdProof();
    h.state.sendResult = { ok: false, code: "no_account", message: "We couldn't find an Aarna account with that email. Create an account first." };
    expect(await sendEmailCodeForPhone("new@example.com")).toEqual({
      ok: false,
      code: "no_account",
      message: "We couldn't find an Aarna account with that email. Create an account first.",
    });
    expect(h.jar.has(PHONE_PROOF_COOKIE)).toBe(true); // they can fix a typo without a new SMS
  });

  it("passes a refusal from email sign-in (invalid address, rate limit) back to the person", async () => {
    holdProof();
    h.state.sendResult = { ok: false, message: "Please enter a valid email" };
    expect(await sendEmailCodeForPhone("nope")).toMatchObject({ ok: false, message: "Please enter a valid email" });
  });
});

describe("verifyEmailAndLinkPhone", () => {
  it("does nothing at all when the feature is switched off", async () => {
    vi.stubEnv("PHONE_LOGIN_ENABLED", "");
    holdProof();
    expect(await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" })).toMatchObject({ ok: false, code: "unavailable" });
    expect(h.calls.verifyEmailOtp).toEqual([]);
  });

  it("without a proven number the email code is not even checked — nobody gets signed in half-way", async () => {
    expect(await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" })).toMatchObject({ ok: false, code: "proof_expired" });
    expect(h.calls.verifyEmailOtp).toEqual([]);
    expect(h.calls.saved).toEqual([]);
  });

  it("an expired proof is refused BEFORE the email code is spent", async () => {
    holdProof(PHONE, SECRET, Date.now() - 11 * 60_000);
    expect(await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" })).toMatchObject({ ok: false, code: "proof_expired" });
    expect(h.order).not.toContain("verifyEmailOtp");
  });

  it("a wrong email code links nothing and keeps the proof, so the person can try again", async () => {
    holdProof();
    h.state.verifyResult = { ok: false, message: "Invalid or expired code" };
    const r = await verifyEmailAndLinkPhone({ email: EMAIL, code: "000000" });
    expect(r).toMatchObject({ ok: false, code: "bad_code", message: "Invalid or expired code" });
    expect(h.calls.saved).toEqual([]);
    expect(h.jar.has(PHONE_PROOF_COOKIE)).toBe(true);
  });

  it("the right email code signs in as that email's account AND links the proven number to it, in that order", async () => {
    holdProof();
    const r = await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" });
    expect(r).toEqual({ ok: true, linked: true, maskedPhone: "+91 ••••••3210" });
    expect(h.calls.verifyEmailOtp).toEqual([{ email: EMAIL, code: "123456" }]);
    expect(h.calls.saved).toEqual([{ customerId: CUSTOMER, phone: PHONE }]);
    expect(h.order.indexOf("verifyEmailOtp")).toBeLessThan(h.order.indexOf("save"));
  });

  it("the account the number was taken from is told", async () => {
    holdProof();
    h.state.previousOwner = { email: "old@example.com", fullName: "Old Owner" };
    await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" });
    expect(h.calls.notified).toEqual([{ previous: h.state.previousOwner, phone: PHONE }]);
  });

  it("passes a typed-in name on for a NEW account — trimmed, tidied and capped; anything unusable becomes no name", async () => {
    // The "number verified" proof is spent by each attempt, so hold a fresh one each time.
    for (const fullName of ["  Asha   Rao  ", "x".repeat(500), " a ", undefined, 42 as unknown as string]) {
      holdProof();
      await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456", fullName });
    }
    expect(h.calls.verifyEmailOtp.map((c) => c.fullName)).toEqual([
      "Asha Rao",
      "x".repeat(100),
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("links the account the email code was verified for — NOT whoever the session cookies say is signed in", async () => {
    holdProof();
    // The browser still carries an older session for someone else (h.state.sessionCustomer).
    await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" });
    expect(h.calls.saved).toEqual([{ customerId: CUSTOMER, phone: PHONE }]);
    expect(h.calls.saved[0].customerId).not.toBe(h.state.sessionCustomer!.id);
    expect(h.order).not.toContain("getCurrentCustomer");
  });

  it("links the number from the SIGNED COOKIE only — a number smuggled into the request is ignored", async () => {
    holdProof("9876543210");
    await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456", phone: "9999999999" } as never);
    expect(h.calls.saved).toEqual([{ customerId: CUSTOMER, phone: "9876543210" }]);
  });

  it("the proof is single use: once linked, it can't be spent again", async () => {
    holdProof();
    await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" });
    expect(h.jar.has(PHONE_PROOF_COOKIE)).toBe(false);
    h.calls.saved = [];
    h.calls.verifyEmailOtp = [];
    expect(await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" })).toMatchObject({ ok: false, code: "proof_expired" });
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.verifyEmailOtp).toEqual([]);
  });

  it("an ADMIN account signs in by email as usual but is never linked to a number — and the proof is still cleared", async () => {
    holdProof();
    h.state.admins = new Set([CUSTOMER]);
    expect(await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" })).toEqual({ ok: true, linked: false });
    expect(h.calls.saved).toEqual([]);
    expect(h.jar.has(PHONE_PROOF_COOKIE)).toBe(false);
  });

  it("if the number can't be saved the person is still signed in and told to add it from their profile — and the log has no number", async () => {
    holdProof();
    h.state.saveThrows = true;
    expect(await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" })).toEqual({ ok: true, linked: false });
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).not.toContain(PHONE);
    expect(logged).not.toContain(CUSTOMER);
    expect(logged).toContain("phone-email-link");
    expect(h.calls.notified).toEqual([]); // nothing moved, so nobody is told it did
  });

  it("no account id came back with the verified code → still signed in, not linked", async () => {
    holdProof();
    h.state.verifyResult = { ok: true };
    expect(await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" })).toEqual({ ok: true, linked: false });
    expect(h.calls.saved).toEqual([]);
  });

  it("an unexpected crash is a generic error — the message never echoes the email it was handling", async () => {
    holdProof();
    h.state.verifyThrows = true;
    const r = await verifyEmailAndLinkPhone({ email: EMAIL, code: "123456" });
    expect(r).toMatchObject({ ok: false, code: "error" });
    expect(JSON.stringify(r)).not.toContain(EMAIL);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(EMAIL);
  });
});
