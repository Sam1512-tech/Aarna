/**
 * Mobile-number helpers that are safe to import from BOTH the browser and the
 * server — no Node APIs, no secrets. (The crypto + config half lives in
 * `lib/auth/phone.ts`, which must stay server-only.)
 */

/** Digits in the one-time code the customer types. */
export const PHONE_OTP_LENGTH = 6;

/**
 * Normalises whatever a person typed or pasted into the bare 10-digit Indian
 * mobile number, or `null` if it isn't one.
 *
 * Accepts "98765 43210", "+91 98765-43210", "919876543210", "09876543210".
 * Indian mobile numbers are 10 digits starting 6–9, so a landline, a short
 * code, a number with a stray digit, or anything that merely "looks long
 * enough" is refused rather than guessed at — a wrong guess here would send
 * a real SMS (which costs money) to the wrong person.
 *
 * Two cities' landlines also come to 10 digits starting 7 or 8 once the leading 0
 * is gone: Bengaluru (080) and Ahmedabad (079). A landline there starts 2 or 4
 * after the city code, which no mobile number does.
 */
export function normalizeIndianMobile(input: string): string | null {
  const digits = input.replace(/\D/g, "");
  let national = digits;
  if (digits.length === 12 && digits.startsWith("91")) national = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) national = digits.slice(1);
  if (/^(80|79)[24]/.test(national)) return null;
  return /^[6-9]\d{9}$/.test(national) ? national : null;
}

/** "+91 ••••••3210" — enough for the customer to recognise their own number. */
export function maskIndianMobile(national: string): string {
  return `+91 ${"•".repeat(6)}${national.slice(-4)}`;
}

/** Machine-readable failure reasons the UI can react to (never match on `message`). */
export type PhoneLoginFailure =
  | "unavailable" // feature switched off / not configured
  | "invalid_phone"
  | "rate_limited"
  | "cooldown"
  | "not_allowed" // the account this number belongs to can't use mobile sign-in (admin / disabled)
  | "not_signed_in" // "add a number" needs a signed-in customer
  | "send_failed"
  | "bad_code"
  | "expired"
  | "proof_expired" // the "number verified" step timed out before the email step finished
  | "no_account" // sign-in only: no Aarna account has this email — go and create one
  | "error";

export interface PhoneLoginResult {
  ok: boolean;
  message?: string;
  code?: PhoneLoginFailure;
  /** Set on a successful send, e.g. "+91 ••••••3210". */
  maskedPhone?: string;
  /**
   * Set when the SMS code was right but the number isn't linked to an account
   * yet: the next step is to add + verify an email (lib/actions/phone-email-link.ts).
   */
  needsEmail?: boolean;
  /** Set by the email step: whether the number is now linked to the account that just signed in. */
  linked?: boolean;
}
