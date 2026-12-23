/**
 * Server-side half of mobile-number (SMS OTP) login: the on/off switch, the
 * code generator, and the code hashing. Imports Node's crypto and reads
 * secrets, so it must NEVER be imported from a client component — the
 * browser-safe helpers are in `lib/auth/phone-format.ts`.
 *
 * Design in one paragraph: MSG91 is only the *SMS courier*. We generate the
 * 6-digit code ourselves, store only a keyed hash of it, and verify it
 * ourselves (expiry, attempt cap, single use — see lib/db/queries/phone-login.ts).
 * That keeps every decision that matters in code we can read and test, and
 * means a malformed/optimistic reply from an SMS vendor can never be mistaken
 * for "the customer proved they own this number".
 */
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { PHONE_OTP_LENGTH } from "./phone-format";

/** How long a code stays valid. Also sent to MSG91 so its SMS wording matches. */
export const PHONE_OTP_TTL_MINUTES = 10;
/** Wrong guesses allowed against ONE code before it is dead (6 digits → 1 in 200,000 per code). */
export const PHONE_OTP_MAX_ATTEMPTS = 5;
/** Minimum gap between two codes for the same number. */
export const PHONE_OTP_RESEND_COOLDOWN_SECONDS = 30;

export interface PhoneLoginConfig {
  msg91AuthKey: string;
  msg91TemplateId: string;
  /** Secret that keys the code hash, so a leaked database row can't be brute-forced offline. */
  otpSecret: string;
}

/** Env values pasted into dashboards often carry a stray newline/space — trim, and treat empty as unset. */
function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

/**
 * The feature's single gate. Returns the config ONLY when mobile login has
 * been deliberately switched on (`PHONE_LOGIN_ENABLED=true`) AND every
 * credential it needs is present — otherwise `null`, and every caller treats
 * that as "this login method does not exist": the button is hidden, the page
 * 404s, and both server actions refuse. A half-configured deploy therefore
 * can't show customers a login option that then fails.
 */
export function getPhoneLoginConfig(): PhoneLoginConfig | null {
  if (env("PHONE_LOGIN_ENABLED") !== "true") return null;

  const msg91AuthKey = env("MSG91_AUTH_KEY");
  const msg91TemplateId = env("MSG91_OTP_TEMPLATE_ID");
  const otpSecret = env("PHONE_OTP_SECRET");

  if (!msg91AuthKey || !msg91TemplateId || !otpSecret) return null;
  // A short secret defeats the point of keying the hash.
  if (otpSecret.length < 32) return null;
  // The session is minted with the Supabase service-role key — without it
  // there is no way to sign anyone in, so don't offer the option.
  if (!env("SUPABASE_SERVICE_ROLE_KEY") || !env("NEXT_PUBLIC_SUPABASE_URL")) return null;

  return { msg91AuthKey, msg91TemplateId, otpSecret };
}

export function isPhoneLoginEnabled(): boolean {
  return getPhoneLoginConfig() !== null;
}

/** Uniformly random, zero-padded 6-digit code (crypto.randomInt, not Math.random). */
export function generateOtpCode(): string {
  return randomInt(0, 10 ** PHONE_OTP_LENGTH)
    .toString()
    .padStart(PHONE_OTP_LENGTH, "0");
}

/**
 * Keyed hash of a code. Bound to the code row's id and the number as well as
 * the secret, so a hash copied from one row can't be replayed against another.
 *
 * `purpose` binds it to what the code is FOR: a sign-in code (the default —
 * unchanged, so nothing issued before this existed is affected) can't be typed
 * into "add this number to my account", and a code sent to add a number to one
 * account (`link:<customer id>`) can't be used by a different account.
 */
export function hashOtpCode(
  secret: string,
  codeId: string,
  phone: string,
  code: string,
  purpose?: string,
): string {
  const parts = purpose ? [codeId, phone, code, purpose] : [codeId, phone, code];
  return createHmac("sha256", secret).update(parts.join(":")).digest("hex");
}

/** Purpose string for a code that proves a number for one specific signed-in account. */
export function linkPurpose(customerId: string): string {
  return `link:${customerId}`;
}

/** Constant-time comparison of a stored hash against the hash of what was typed. */
export function otpMatches(
  secret: string,
  codeId: string,
  phone: string,
  code: string,
  storedHash: string,
  purpose?: string,
): boolean {
  const expected = Buffer.from(hashOtpCode(secret, codeId, phone, code, purpose), "hex");
  const actual = Buffer.from(storedHash, "hex");
  // timingSafeEqual throws on a length mismatch (a corrupt/empty stored value)
  // — treat that as "no match" instead of letting it surface as a 500.
  if (expected.length !== actual.length || actual.length === 0) return false;
  return timingSafeEqual(expected, actual);
}

/** Last 4 digits only — enough to correlate a log line, never the whole number. */
export function tail(phone: string): string {
  return `…${phone.slice(-4)}`;
}

/**
 * A log-safe description of an error. Never `err.message`: a failed Drizzle
 * query's message is "Failed query: <sql> params: <params>", which here would
 * print the customer's phone, email and code hash into the logs.
 */
export function errorTag(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  const e = err as Error & { status?: number; code?: string; cause?: { code?: string } };
  const detail = [e.status, e.code, e.cause?.code].filter((v) => v !== undefined && v !== null).join("/");
  return detail ? `${e.name} (${detail})` : e.name;
}

/**
 * Like `errorTag`, but for a failed SMS send: MSG91's own refusal reason ("Template
 * ID not found", "insufficient balance"…) is what an admin needs to fix a go-live
 * problem, and `Msg91Error` messages are built to never carry the code or the
 * full number (lib/msg91) — so they are logged, with any long digit run masked
 * in case MSG91 echoes the number back. (Matched by name, not `instanceof`, so
 * this file doesn't import the SMS module.)
 */
export function sendFailureTag(err: unknown): string {
  if (err instanceof Error && err.name === "Msg91Error") {
    return `Msg91Error: ${err.message.replace(/\d{6,}/g, "…")}`;
  }
  return errorTag(err);
}
