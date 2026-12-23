"use server";

/**
 * Mobile-number (SMS OTP) login — the front door.
 *
 * Anyone enters a mobile number and types the 6-digit code we text them. What
 * happens next depends on whether that number is LINKED to an account:
 *
 *   - Linked (the number was verified before): signed in as THAT account — same
 *     customer id, orders, addresses, wishlist and cart as email or Google.
 *   - Not linked (first time, or never used a number before): the number is now
 *     PROVEN, but not tied to anyone, so we ask for an email and mail it a code
 *     (lib/actions/phone-email-link.ts). The right email code signs them in as
 *     that email's account — an existing customer finds their past orders — and
 *     links the number to it. (A brand-new email only becomes an account from the
 *     Create account page; Sign in refuses it.)
 *     From then on it's just the number and the SMS.
 *
 * It never creates an account on the strength of a number alone: this store's
 * order / invoice / return pipeline is keyed on a customer having a verified
 * email, so a phone-only account would be half-broken. Why not Supabase's
 * built-in phone auth: it would create a separate email-less auth user (the
 * "silently signed out" bug class this project has been bitten by) and can't
 * map a number onto an existing customer. Instead we verify the code ourselves
 * and sign the matched customer in through the same session mechanism every
 * other method ends in.
 *
 * The rules that make this safe (each one is tested):
 *   - The feature does nothing unless explicitly switched on + fully configured.
 *   - "Whose number is this" comes ONLY from a number someone VERIFIED. A number
 *     typed on an order, a profile or an address proves nothing about who holds
 *     the SIM, so it never signs anybody in.
 *   - A code goes to any valid Indian mobile (first-time visitors need that), so
 *     the cost is bounded instead: per number, per number per day, per IP, per
 *     IP per day, and a site-wide daily budget that pauses sending and emails
 *     the admins. The reply is the same whether or not the number is known.
 *   - The code is 6 random digits, stored only as a keyed hash, valid 10
 *     minutes, 5 guesses, single use; a newer code retires older ones.
 *   - Rate limits per number and per IP — on sending AND on guessing.
 *   - A linked number is re-resolved at verify time; the signed-in user's id is
 *     checked against the matched customer's id before the session is kept.
 *     Admin, banned and unconfirmed accounts never sign in by SMS.
 *
 * "use server" files may only export async functions — shared types and
 * constants live in lib/auth/phone-format.ts and lib/auth/phone.ts.
 */

import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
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
  errorTag,
  generateOtpCode,
  getPhoneLoginConfig,
  hashOtpCode,
  otpMatches,
  sendFailureTag,
  tail,
} from "@/lib/auth/phone";
import { PHONE_PROOF_COOKIE, PHONE_PROOF_TTL_SECONDS, signPhoneProof } from "@/lib/auth/phone-proof";
import {
  claimLoginCodeAttempt,
  consumeLoginCode,
  findCustomerIdByPhone,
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
  not_allowed:
    "We can't sign you in with this number. Please use your email or Google instead.",
  send_failed:
    "We couldn't send the code right now. Please try again in a moment, or sign in with your email.",
  bad_code: "That code isn't right. Please check it and try again.",
  expired: "That code has expired or is no longer valid. Please request a new one.",
  error: "Something went wrong. Please try again, or sign in with your email.",
} as const;

function fail(code: keyof typeof MESSAGES): PhoneLoginResult {
  return { ok: false, code, message: MESSAGES[code] };
}

type LoginTarget =
  | { kind: "ok"; customerId: string; email: string }
  /** Nobody has verified this number — the first-time path (add an email). */
  | { kind: "none" }
  /** A verified owner exists but that account may not sign in by SMS. */
  | { kind: "not_allowed" };

/**
 * Who — if anyone — has this number linked, and may they sign in with it? Used
 * after the right code is typed, so what is true NOW decides (an account could
 * have been banned, or the number moved, since the SMS went out).
 */
async function resolveLoginTarget(phone: string): Promise<LoginTarget> {
  const customerId = await findCustomerIdByPhone(phone);
  if (!customerId) return { kind: "none" };

  const admin = createSupabaseAdminClient();
  const { data, error } = await admin.auth.admin.getUserById(customerId);
  // A real lookup failure (network, Supabase down) must not read as "this
  // account can't use phone login" — let it surface as a generic error.
  if (error && error.status !== 404) throw error;
  const user = data?.user;
  // A link whose account no longer exists is a stale row, not an owner: treat
  // the number as unlinked so its holder can link it again.
  if (!user) return { kind: "none" };
  if (!user.email) return { kind: "not_allowed" };

  // Only accounts whose email is confirmed. Signing in by phone mints a
  // session that also marks the email confirmed; allowing that for an
  // UNconfirmed email would let someone who registered with another person's
  // email confirm it without ever owning it.
  if (!user.email_confirmed_at) return { kind: "not_allowed" };
  if (user.banned_until && new Date(user.banned_until).getTime() > Date.now()) {
    return { kind: "not_allowed" };
  }
  // Admin accounts (refunds, orders, catalogue) keep the stronger email /
  // Google methods — a SIM swap must not become admin access.
  if (await isAdminAccount(user.id, user.email)) return { kind: "not_allowed" };

  return { kind: "ok", customerId: user.id, email: user.email };
}

/**
 * Step 1 — "send me a code". Texts any valid Indian mobile; the reply never says
 * whether the number is known (see the cost bounds in the file header).
 */
export async function sendPhoneLoginOtp(phoneInput: string): Promise<PhoneLoginResult> {
  try {
    const config = getPhoneLoginConfig();
    if (!config) return fail("unavailable");

    const phone = normalizeIndianMobile(String(phoneInput ?? ""));
    if (!phone) return fail("invalid_phone");

    const ip = await getClientIp();
    const [byPhone, byPhoneDaily, byIp, byIpDaily] = await Promise.all([
      checkRateLimit(`phone-otp:phone:${phone}`, RATE_LIMITS.phoneOtpSendByPhone),
      checkRateLimit(`phone-otp-day:phone:${phone}`, RATE_LIMITS.phoneOtpSendByPhoneDaily),
      checkRateLimit(`phone-otp:ip:${ip}`, RATE_LIMITS.phoneOtpSendByIp),
      checkRateLimit(`phone-otp-day:ip:${ip}`, RATE_LIMITS.phoneOtpSendByIpDaily),
    ]);
    if (!byPhone.allowed || !byPhoneDaily.allowed || !byIp.allowed || !byIpDaily.allowed) {
      return fail("rate_limited");
    }

    // The hard ceiling on SMS spend if anything ever goes wrong upstream (or is
    // being abused): past it nothing is sent, the admins are emailed once, and
    // customers fall back to email or Google. Counted per real send attempt.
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
      console.error(`[phone-login] SMS send failed for ${tail(phone)}:`, sendFailureTag(err));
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
 * Step 2 — "here's the code". A linked number signs the customer in (session
 * cookies set, guest cart merged). A number nobody has linked yet comes back as
 * `{ ok: true, needsEmail: true }` with a short-lived signed cookie recording
 * that this browser proved it — the email step finishes the job.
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

    // Who has this number NOW — an account could have been banned, or the
    // number moved, since the SMS went out.
    const target = await resolveLoginTarget(phone);
    if (target.kind === "not_allowed") return fail("not_allowed");

    if (target.kind === "none") {
      // The number is proven but belongs to nobody yet. Remember that in this
      // browser only, for a few minutes — the email step links it.
      const cookieStore = await cookies();
      cookieStore.set(PHONE_PROOF_COOKIE, signPhoneProof(config.otpSecret, phone), {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
        maxAge: PHONE_PROOF_TTL_SECONDS,
      });
      return { ok: true, needsEmail: true, maskedPhone: maskIndianMobile(phone) };
    }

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
