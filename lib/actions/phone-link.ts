"use server";

/**
 * "Add / change my mobile number" under Your profile — for someone who is
 * already signed in (by email, Google, or an earlier mobile sign-in).
 *
 * The first-time path for a visitor who arrives with only a number lives in
 * lib/actions/phone-email-link.ts (SMS code, then an email code). This is the
 * same proof the other way round: the account's email is already verified
 * (they are signed in), so the SMS code is what proves the number. Either way
 * the result is a row in customer_verified_phones, and from then on
 * `sendPhoneLoginOtp` recognises that number and signs them in as the same
 * account. No phone-only accounts ever exist, for the reason given in
 * lib/actions/phone-auth.ts.
 *
 * This is the one place a signed-in customer can make us text a number THEY
 * typed, so it carries its own bounds on top of the sign-in ones:
 *   - only a signed-in, email-confirmed, non-admin customer;
 *   - at most 5 codes a day per account, and a SITE-WIDE budget of its own
 *     (100/day) that is separate from the sign-in budget, so abuse of one can
 *     never lock customers out of the other;
 *   - the per-number and per-IP send caps are SHARED with sign-in, so the
 *     total texts to any one number stay capped however they were requested.
 * A number belongs to whoever proves they hold it NOW: verifying a number that
 * another account had verified moves it (the previous account just loses
 * mobile sign-in and keeps email / Google, and is told so by email). The alternative — first claim wins
 * for ever — would let a recycled number sign its new holder in as the old one.
 * The code is purpose-bound (lib/auth/phone.ts → linkPurpose): a sign-in code
 * can't be typed in here, and a code sent for one account is useless to another.
 *
 * "use server" files may only export async functions — shared types live in
 * lib/auth/phone-format.ts.
 */

import { randomUUID } from "node:crypto";
import { getCurrentCustomer } from "@/lib/actions/auth";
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
  linkPurpose,
  otpMatches,
  sendFailureTag,
  tail,
} from "@/lib/auth/phone";
import { notifyPhoneMoved } from "@/lib/auth/phone-moved";
import {
  claimLoginCodeAttempt,
  consumeLoginCode,
  isAdminAccount,
  issueLoginCode,
  removeVerifiedPhone,
  saveVerifiedPhone,
  voidLoginCode,
} from "@/lib/db/queries/phone-login";
import { sendOtpSms } from "@/lib/msg91";
import { checkRateLimit, getClientIp, RATE_LIMITS } from "@/lib/security/rate-limit";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const MESSAGES = {
  unavailable: "Mobile sign-in isn't available right now. Please try again later.",
  admin: "Mobile sign-in isn't available for this account.",
  not_signed_in: "Please sign in first, then add your mobile number.",
  invalid_phone: "Enter a valid 10-digit mobile number.",
  rate_limited: "Too many attempts — please wait a while and try again.",
  cooldown: "A code was just sent. Please wait a few seconds before asking for another.",
  send_failed: "We couldn't send the code right now. Please try again in a moment.",
  bad_code: "That code isn't right. Please check it and try again.",
  expired: "That code has expired or is no longer valid. Please request a new one.",
  error: "Something went wrong. Please try again.",
} as const;

function fail(key: keyof typeof MESSAGES): PhoneLoginResult {
  // "admin" is reported as plain "unavailable" to the caller — one machine
  // code for "this account can't use it", its own words for the person.
  const code = key === "admin" ? "unavailable" : key;
  return { ok: false, code, message: MESSAGES[key] };
}

type Who =
  | { kind: "ok"; customerId: string }
  | { kind: "signed_out" }
  | { kind: "not_allowed" };

/**
 * Who is asking. Must be signed in with a CONFIRMED email (the proof that this
 * is a real, reachable person) and must not be an admin — admins keep email /
 * Google, a SIM swap must never become admin access.
 */
async function resolveCaller(): Promise<Who> {
  const supabase = await createSupabaseServerClient();
  const { data } = await supabase.auth.getUser();
  const user = data.user;
  if (!user || !user.email) return { kind: "signed_out" };
  if (!user.email_confirmed_at) return { kind: "not_allowed" };
  // A disabled account may still hold an unexpired token — same rule as sign-in.
  if (user.banned_until && new Date(user.banned_until).getTime() > Date.now()) {
    return { kind: "not_allowed" };
  }

  // Also makes sure the customers row exists (it self-heals) — the verified
  // number hangs off it.
  const customer = await getCurrentCustomer();
  if (!customer) return { kind: "signed_out" };
  if (customer.id !== user.id) {
    // getCurrentCustomer may hand back the row for the same confirmed email even
    // when its id was never this auth user's (lib/db/queries/customer-lookup.ts).
    // That person is signed in and the row is theirs, but mobile sign-in is keyed
    // on the sign-in id (the number's row must point at customers.id AND look the
    // account up by that same id), so it can't work for them: say so, truthfully,
    // rather than "please sign in" or a "Done" that doesn't work. A row with a
    // different id AND a different email is someone else's: signed out, as before.
    const sameEmail = customer.email?.trim().toLowerCase() === user.email.trim().toLowerCase();
    return { kind: sameEmail ? "not_allowed" : "signed_out" };
  }

  if (await isAdminAccount(user.id, user.email)) return { kind: "not_allowed" };
  return { kind: "ok", customerId: user.id };
}

/** Step 1 — "text me a code to confirm this number is mine". */
export async function sendPhoneLinkOtp(phoneInput: string): Promise<PhoneLoginResult> {
  try {
    const config = getPhoneLoginConfig();
    if (!config) return fail("unavailable");

    const phone = normalizeIndianMobile(String(phoneInput ?? ""));
    if (!phone) return fail("invalid_phone");

    const who = await resolveCaller();
    if (who.kind === "signed_out") return fail("not_signed_in");
    if (who.kind === "not_allowed") return fail("admin");

    // Same per-number / per-IP counters as sign-in (shared keys) so the total
    // texts any one number can receive are capped whichever flow asked.
    const ip = await getClientIp();
    const [byCustomer, byPhone, byPhoneDaily, byIp, byIpDaily] = await Promise.all([
      checkRateLimit(`phone-link:customer:${who.customerId}`, RATE_LIMITS.phoneLinkSendByCustomerDaily),
      checkRateLimit(`phone-otp:phone:${phone}`, RATE_LIMITS.phoneOtpSendByPhone),
      checkRateLimit(`phone-otp-day:phone:${phone}`, RATE_LIMITS.phoneOtpSendByPhoneDaily),
      checkRateLimit(`phone-otp:ip:${ip}`, RATE_LIMITS.phoneOtpSendByIp),
      checkRateLimit(`phone-otp-day:ip:${ip}`, RATE_LIMITS.phoneOtpSendByIpDaily),
    ]);
    if (!byCustomer.allowed || !byPhone.allowed || !byPhoneDaily.allowed || !byIp.allowed || !byIpDaily.allowed) {
      return fail("rate_limited");
    }

    const budget = await checkRateLimit("phone-link-global:day", RATE_LIMITS.phoneLinkSendGlobalDaily);
    if (!budget.allowed) return fail("rate_limited");

    const codeId = randomUUID();
    const code = generateOtpCode();
    const purpose = linkPurpose(who.customerId);
    // Record the code BEFORE texting it — never send a code we can't verify.
    const issued = await issueLoginCode({
      id: codeId,
      phone,
      codeHash: hashOtpCode(config.otpSecret, codeId, phone, code, purpose),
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
      await voidLoginCode(codeId).catch(() => undefined);
      console.error(`[phone-link] SMS send failed for ${tail(phone)}:`, sendFailureTag(err));
      return fail("send_failed");
    }

    return {
      ok: true,
      maskedPhone: maskIndianMobile(phone),
      message: `We've sent a ${PHONE_OTP_LENGTH}-digit code to ${maskIndianMobile(phone)}.`,
    };
  } catch (err) {
    console.error("[phone-link] sendPhoneLinkOtp error:", errorTag(err));
    return fail("error");
  }
}

export interface VerifyPhoneLinkInput {
  phone: string;
  code: string;
}

/** Step 2 — "here's the code": the number becomes this account's sign-in number. */
export async function verifyPhoneLinkOtp(input: VerifyPhoneLinkInput): Promise<PhoneLoginResult> {
  try {
    const config = getPhoneLoginConfig();
    if (!config) return fail("unavailable");

    const phone = normalizeIndianMobile(String(input?.phone ?? ""));
    if (!phone) return fail("invalid_phone");
    const code = String(input?.code ?? "").trim();
    if (!new RegExp(`^\\d{${PHONE_OTP_LENGTH}}$`).test(code)) {
      return { ok: false, code: "bad_code", message: `Enter the ${PHONE_OTP_LENGTH}-digit code.` };
    }

    const who = await resolveCaller();
    if (who.kind === "signed_out") return fail("not_signed_in");
    if (who.kind === "not_allowed") return fail("admin");

    const ip = await getClientIp();
    const [byPhone, byIp] = await Promise.all([
      checkRateLimit(`phone-otp-verify:phone:${phone}`, RATE_LIMITS.phoneOtpVerifyByPhone),
      checkRateLimit(`phone-otp-verify:ip:${ip}`, RATE_LIMITS.phoneOtpVerifyByIp),
    ]);
    if (!byPhone.allowed || !byIp.allowed) return fail("rate_limited");

    // Spend one guess against the newest open code (atomic, capped per code).
    const claimed = await claimLoginCodeAttempt(phone);
    if (!claimed) return fail("expired");

    if (!otpMatches(config.otpSecret, claimed.id, phone, code, claimed.codeHash, linkPurpose(who.customerId))) {
      return fail("bad_code");
    }

    // Single use: if a concurrent request already redeemed this code, stop.
    if (!(await consumeLoginCode(claimed.id))) return fail("expired");

    // Typing the right code proves the person holds this number right now, so
    // it becomes this account's — taking it from any account that had it.
    const previous = await saveVerifiedPhone(who.customerId, phone);
    notifyPhoneMoved(previous, phone);

    return { ok: true, maskedPhone: maskIndianMobile(phone) };
  } catch (err) {
    console.error("[phone-link] verifyPhoneLinkOtp error:", errorTag(err));
    return fail("error");
  }
}

/** Stops this account signing in with its mobile number. */
export async function removeLinkedPhone(): Promise<PhoneLoginResult> {
  try {
    // Same switch as the rest: with mobile sign-in off, this does nothing and
    // touches nothing (the table needn't even exist yet).
    if (!getPhoneLoginConfig()) return fail("unavailable");
    const who = await resolveCaller();
    if (who.kind === "signed_out") return fail("not_signed_in");
    if (who.kind === "not_allowed") return fail("admin");
    await removeVerifiedPhone(who.customerId);
    return { ok: true };
  } catch (err) {
    console.error("[phone-link] removeLinkedPhone error:", errorTag(err));
    return fail("error");
  }
}
