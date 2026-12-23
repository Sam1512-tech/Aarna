/**
 * Short-lived notes this browser keeps between two steps of signing in. Neither
 * proves anything about who someone is.
 */

/** Where a new customer was heading (e.g. /checkout) when they had to go and confirm their email. */
export const AFTER_CONFIRM_COOKIE = "aarna_after_confirm";
export const AFTER_CONFIRM_SECONDS = 60 * 60;
/** Only the page that uses it needs to receive it. */
export const AFTER_CONFIRM_PATH = "/auth/callback";

/** A password-reset email went out from here moments ago (see sendEmailOtp). */
export const RESET_SENT_COOKIE = "aarna_reset_sent";
/** Supabase emails one address at most once a minute. */
export const RESET_SENT_SECONDS = 60;
