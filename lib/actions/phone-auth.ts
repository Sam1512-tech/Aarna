"use server";

/**
 * Mobile-number (SMS OTP) login.
 *
 * Who this is for: an EXISTING customer whose mobile number is the phone on a
 * PAID order they placed (money taken, or a cash-on-delivery order the courier
 * delivered). They enter the number,
 * get a 6-digit SMS, and are signed in as THEIR EXISTING ACCOUNT — same
 * customer id, same orders, addresses, wishlist and cart as signing in with
 * email or Google. It never creates a new account: this store's whole order /
 * invoice / return pipeline is keyed on a customer having an email, so a
 * phone-only account would be half-broken. A new visitor signs up with email
 * or Google; once they've ordered, their number is on file and works here.
 *
 * Why not Supabase's built-in phone auth: it would create a separate
 * phone-only auth user (no email → `customers.email` is NOT NULL → the
 * "silently signed out" bug class this project has already been bitten by),
 * and it can't map a number onto an existing customer. Instead we verify the
 * code ourselves and then sign the matched customer in through the same
 * session mechanism every other method ends in.
 *
 * The rules that make this safe (each one is tested):
 *   - The feature does nothing unless explicitly switched on + fully configured.
 *   - SMS only ever goes to a number that matches EXACTLY ONE customer, whose
 *     account has a confirmed email, isn't banned, and isn't an admin. No
 *     match / ambiguous match → no SMS is sent and the customer is pointed to
 *     email/Google. "Matches" means a PAID order — never the profile or an
 *     address, which a signed-in user types in unverified — so nobody can use
 *     this to text an arbitrary number without paying for an order first, and
 *     a global daily SMS budget caps the damage even then.
 *   - The code is 6 random digits, stored only as a keyed hash, valid 10
 *     minutes, 5 guesses, single use; a newer code retires older ones.
 *   - Rate limits per number, per number per day, and per IP — on sending AND
 *     on guessing.
 *   - The match is re-resolved at verify time; the signed-in user's id is
 *     checked against the matched customer's id before the session is kept.
 *
 * "use server" files may only export async functions — shared types and
 * constants live in lib/auth/phone-format.ts and lib/auth/phone.ts.
 */

import { randomUUID } from "node:crypto";
import type { EmailOtpType } from "@supabase/supabase-js";
import { mergeGuestCartOnLogin } from "@/lib/actions/cart";
import {
  PHONE_OTP_LENGTH,
  maskIndianMobile,
  normalizeIndianMobile,
  type PhoneLoginResult,
} from "@/lib/auth/phone-format";
import {
  PHONE_OTP_RESEND_COOLDOWN_SECONDS,
  PHONE_OTP_TTL_MINUTES,
  generateOtpCode,
  getPhoneLoginConfig,
  hashOtpCode,
  otpMatches,
} from "@/lib/auth/phone";
import {
  claimLoginCodeAttempt,
  consumeLoginCode,
  findCustomerIdsByPhone,
  isAdminAccount,
  issueLoginCode,
  voidLoginCode,
} from "@/lib/db/queries/phone-login";
import { sendOtpSms } from "@/lib/msg91";
import { checkRateLimit, getClientIp, RATE_LIMITS } from "@/lib/security/rate-limit";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const MESSAGES = {
  unavailable: "Mobile sign-in isn't available right now. Please use your email or Google.",
  invalid_phone: "Enter a valid 10-digit mobile number.",
  rate_limited: "Too many attempts — please wait a few minutes and try again.",
  cooldown: "A code was just sent. Please wait a few seconds before asking for another.",
  no_account:
    "We couldn't find an account with this number. Please sign in with your email or Google — once you've placed an order, you can use your mobile number next time.",
  ambiguous:
    "This number is linked to more than one account, so we can't sign you in with it. Please use your email or Google instead.",
  send_failed:
    "We couldn't send the code right now. Please try again in a moment, or sign in with your email.",
  bad_code: "That code isn't right. Please check it and try again.",
  expired: "That code has expired or is no longer valid. Please request a new one.",
  error: "Something went wrong. Please try again, or sign in with your email.",
} as const;

function fail(code: keyof typeof MESSAGES): PhoneLoginResult {
  return { ok: false, code, message: MESSAGES[code] };
}

/** Last 4 digits only — enough to correlate a log line, never the whole number. */
function tail(phone: string): string {
  return `…${phone.slice(-4)}`;
}

/**
 * A log-safe description of an error. Never `err.message`: a failed Drizzle
 * query's message is "Failed query: <sql> params: <params>", which here would
 * print the customer's phone, email and code hash into the logs.
 */
function errorTag(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  const e = err as Error & { status?: number; code?: string; cause?: { code?: string } };
  const detail = [e.status, e.code, e.cause?.code].filter((v) => v !== undefined && v !== null).join("/");
  return detail ? `${e.name} (${detail})` : e.name;
}

type LoginTarget =
  | { kind: "ok"; customerId: string; email: string }
  | { kind: "none" }
  | { kind: "ambiguous" }
  | { kind: "not_allowed" };

/**
 * Decides whether — and as whom — this number may sign in. Used before sending
 * a code AND again after the right code is typed, so what we checked when the
 * SMS went out is re-checked when it's redeemed.
 */
async function resolveLoginTarget(phone: string): Promise<LoginTarget> {
  const ids = await findCustomerIdsByPhone(phone);
  if (ids.length === 0) return { kind: "none" };
  // A number on two accounts (a family sharing a phone) — never guess which.
  if (ids.length > 1) return { kind: "ambiguous" };

  const customerId = ids[0];
  const admin = createSupabaseAdminClient();
  const { data, error } = await admin.auth.admin.getUserById(customerId);
  // A real lookup failure (network, Supabase down) must not read as "this
  // account can't use phone login" — let it surface as a generic error.
  if (error && error.status !== 404) throw error;
  const user = data?.user;
  if (!user || !user.email) return { kind: "not_allowed" };

  // Only accounts whose email is confirmed. Signing in by phone mints a
  // session that also marks the email confirmed; allowing that for an
  // UNconfirmed email would let someone who registered with another person's
  // email (and their own phone on an order) confirm it without ever owning it.
  if (!user.email_confirmed_at) return { kind: "not_allowed" };
  if (user.banned_until && new Date(user.banned_until).getTime() > Date.now()) {
    return { kind: "not_allowed" };
  }
  // Admin accounts (refunds, orders, catalogue) keep the stronger email /
  // Google methods — a SIM swap must not become admin access.
  if (await isAdminAccount(user.id, user.email)) return { kind: "not_allowed" };

  return { kind: "ok", customerId: user.id, email: user.email };
}

function targetFailure(target: Exclude<LoginTarget, { kind: "ok" }>): PhoneLoginResult {
  if (target.kind === "ambiguous") return fail("ambiguous");
  // "No such customer" and "a customer who can't use this method" (admin,
  // unconfirmed or disabled account) deliberately read the same — otherwise
  // anyone could ask whether a given number belongs to an admin.
  return fail("no_account");
}

/**
 * Step 1 — "send me a code". Only sends an SMS when the number belongs to
 * exactly one eligible existing customer (see file header).
 */
export async function sendPhoneLoginOtp(phoneInput: string): Promise<PhoneLoginResult> {
  try {
    const config = getPhoneLoginConfig();
    if (!config) return fail("unavailable");

    const phone = normalizeIndianMobile(String(phoneInput ?? ""));
    if (!phone) return fail("invalid_phone");

    // Count every attempt — including ones that end in "no account" — so the
    // lookup itself can't be used to probe which numbers are customers.
    const ip = await getClientIp();
    const [byPhone, byPhoneDaily, byIp] = await Promise.all([
      checkRateLimit(`phone-otp:phone:${phone}`, RATE_LIMITS.phoneOtpSendByPhone),
      checkRateLimit(`phone-otp-day:phone:${phone}`, RATE_LIMITS.phoneOtpSendByPhoneDaily),
      checkRateLimit(`phone-otp:ip:${ip}`, RATE_LIMITS.phoneOtpSendByIp),
    ]);
    if (!byPhone.allowed || !byPhoneDaily.allowed || !byIp.allowed) return fail("rate_limited");

    const target = await resolveLoginTarget(phone);
    if (target.kind !== "ok") return targetFailure(target);

    // Counted only here — after the number has matched a real customer — so
    // someone hammering made-up numbers can't use up the day's budget and lock
    // real customers out. A hard ceiling on SMS spend if anything ever goes
    // wrong upstream; past it, customers simply use email or Google.
    const budget = await checkRateLimit("phone-otp-global:day", RATE_LIMITS.phoneOtpSendGlobalDaily);
    if (!budget.allowed) return fail("rate_limited");

    const codeId = randomUUID();
    const code = generateOtpCode();
    // Record the code BEFORE texting it — never send a code we can't verify.
    const issued = await issueLoginCode({
      id: codeId,
      phone,
      codeHash: hashOtpCode(config.otpSecret, codeId, phone, code),
      ttlMinutes: PHONE_OTP_TTL_MINUTES,
      cooldownSeconds: PHONE_OTP_RESEND_COOLDOWN_SECONDS,
    });
    if (issued === "cooldown") return fail("cooldown");

    try {
      await sendOtpSms({
        authKey: config.msg91AuthKey,
        templateId: config.msg91TemplateId,
        mobile: phone,
        code,
        expiryMinutes: PHONE_OTP_TTL_MINUTES,
      });
    } catch (err) {
      // The customer never got this code — kill it so it can't linger.
      await voidLoginCode(codeId).catch(() => undefined);
      console.error(`[phone-login] SMS send failed for ${tail(phone)}:`, errorTag(err));
      return fail("send_failed");
    }

    return {
      ok: true,
      maskedPhone: maskIndianMobile(phone),
      message: `We've sent a ${PHONE_OTP_LENGTH}-digit code to ${maskIndianMobile(phone)}.`,
    };
  } catch (err) {
    console.error("[phone-login] sendPhoneLoginOtp error:", errorTag(err));
    return fail("error");
  }
}

export interface VerifyPhoneLoginInput {
  phone: string;
  code: string;
}

/**
 * Step 2 — "here's the code". On success the customer is signed in (session
 * cookies set), their guest cart is merged, and the caller can navigate on.
 */
export async function verifyPhoneLoginOtp(input: VerifyPhoneLoginInput): Promise<PhoneLoginResult> {
  try {
    const config = getPhoneLoginConfig();
    if (!config) return fail("unavailable");

    const phone = normalizeIndianMobile(String(input?.phone ?? ""));
    if (!phone) return fail("invalid_phone");
    const code = String(input?.code ?? "").trim();
    if (!new RegExp(`^\\d{${PHONE_OTP_LENGTH}}$`).test(code)) {
      return { ok: false, code: "bad_code", message: `Enter the ${PHONE_OTP_LENGTH}-digit code.` };
    }

    const ip = await getClientIp();
    const [byPhone, byIp] = await Promise.all([
      checkRateLimit(`phone-otp-verify:phone:${phone}`, RATE_LIMITS.phoneOtpVerifyByPhone),
      checkRateLimit(`phone-otp-verify:ip:${ip}`, RATE_LIMITS.phoneOtpVerifyByIp),
    ]);
    if (!byPhone.allowed || !byIp.allowed) return fail("rate_limited");

    // Spend one guess against the newest open code (atomic, capped per code).
    const claimed = await claimLoginCodeAttempt(phone);
    if (!claimed) return fail("expired");

    if (!otpMatches(config.otpSecret, claimed.id, phone, code, claimed.codeHash)) {
      return fail("bad_code");
    }

    // Single use: if a concurrent request already redeemed this code, stop.
    if (!(await consumeLoginCode(claimed.id))) return fail("expired");

    // Re-check who this number belongs to NOW — an account could have been
    // banned, or the number added to a second account, since the SMS went out.
    const target = await resolveLoginTarget(phone);
    if (target.kind !== "ok") return targetFailure(target);

    if (!(await signInAsCustomer(target.customerId, target.email, phone))) {
      return fail("error");
    }

    // Best-effort, like every other sign-in path — never block login on it.
    await mergeGuestCartOnLogin().catch(() => undefined);

    return { ok: true };
  } catch (err) {
    console.error("[phone-login] verifyPhoneLoginOtp error:", errorTag(err));
    return fail("error");
  }
}

/**
 * Turns "this person proved they hold this number" into a normal Supabase
 * session for the matched customer: the admin API mints a one-time token for
 * their email, which the regular server client redeems — setting the same
 * session cookies a password / email-OTP / Google sign-in would. No email is
 * sent by this path.
 *
 * The token type is whatever Supabase reports back (`verification_type`) —
 * for an already-confirmed user it issues a recovery-type token even though
 * we asked for a magic link, and redeeming it with the wrong type fails.
 */
async function signInAsCustomer(customerId: string, email: string, phone: string): Promise<boolean> {
  const admin = createSupabaseAdminClient();
  const { data: link, error: linkError } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
  });
  const hashedToken = link?.properties?.hashed_token;
  const tokenType = link?.properties?.verification_type;
  if (linkError || !hashedToken || !tokenType) {
    console.error(`[phone-login] could not mint sign-in token for ${tail(phone)}:`, linkError ? errorTag(linkError) : "no token returned");
    return false;
  }
  // The token is for whichever account owns this email — it must be the
  // customer we matched by phone, or we'd be signing in as someone else.
  if (link.user?.id !== customerId) {
    console.error(`[phone-login] sign-in token user mismatch for ${tail(phone)} — refusing`);
    return false;
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.verifyOtp({
    token_hash: hashedToken,
    type: tokenType as EmailOtpType,
  });
  if (error || !data.user) {
    console.error(`[phone-login] could not redeem sign-in token for ${tail(phone)}:`, error ? errorTag(error) : "no user returned");
    return false;
  }
  // Belt and braces: never leave a session for anyone but the matched customer.
  if (data.user.id !== customerId) {
    await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    console.error(`[phone-login] session user mismatch for ${tail(phone)} — signed back out`);
    return false;
  }
  return true;
}
