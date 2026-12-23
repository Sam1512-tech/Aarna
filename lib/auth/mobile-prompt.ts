/**
 * The "add your mobile number" nudge on the account pages — the plain rules,
 * with nothing that talks to the database or the request, so they can be tested
 * on their own. The part that reads the request and the database is
 * lib/auth/mobile-prompt-server.ts.
 *
 * Who it is for: someone who is signed in but has no VERIFIED mobile number —
 * in practice a customer who signed up or signs in with email or Google — so
 * they can add one and use the one-time-text-code sign-in next time. It is a
 * nudge, never a gate: nothing is blocked, checkout never asks, and "Not now"
 * hides it for a while.
 */

/** The cookie that remembers "Not now". Its value is the customer's id, so it only quiets the account that asked. */
export const MOBILE_PROMPT_COOKIE = "aarna_mobile_prompt_snoozed";

/** How long "Not now" lasts before the nudge comes back. */
export const MOBILE_PROMPT_SNOOZE_DAYS = 14;

export const MOBILE_PROMPT_SNOOZE_SECONDS = MOBILE_PROMPT_SNOOZE_DAYS * 24 * 60 * 60;

/** True when the cookie says THIS customer already chose "Not now" (another person's cookie on a shared browser doesn't count). */
export function isMobilePromptSnoozed(cookieValue: string | undefined, customerId: string): boolean {
  return typeof cookieValue === "string" && cookieValue !== "" && cookieValue === customerId;
}

/**
 * The profile page has the real "mobile sign-in" card, so the nudge steps aside
 * there. Exact match (plus anything genuinely under it), not a bare prefix —
 * a future "/account/profile-something" must still show it.
 */
export function isAccountProfilePath(pathname: string): boolean {
  return pathname === "/account/profile" || pathname.startsWith("/account/profile/");
}

/**
 * Whether the nudge is due, once we know the facts. An admin account is never
 * linked to a number (by design, see phone-email-link), so it is never nudged.
 */
export function isMobilePromptDue(facts: { isAdmin: boolean; hasVerifiedPhone: boolean }): boolean {
  return !facts.isAdmin && !facts.hasVerifiedPhone;
}
