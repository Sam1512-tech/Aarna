/**
 * Why a link from one of our emails (or Google) didn't sign the person in, as
 * the `?error=` code /login turns into a sentence (AUTH_CALLBACK_ERRORS).
 *
 * The case worth telling apart: a confirmation link opened in a different
 * browser from the one used to sign up — a mail app's built-in browser, or a
 * phone after signing up on a laptop. By then Supabase HAS confirmed the email;
 * only the automatic sign-in needs the original browser. Saying "that link has
 * expired" there sent people off to request links they didn't need.
 */
export type CallbackError =
  | "missing_code"
  | "verification_failed"
  | "google_failed"
  | "other_browser"
  | "reset_other_browser";

export function callbackErrorCode(input: {
  /** Supabase's `error_code` on the URL, when it sent no `?code=`. */
  supabaseCode?: string | null;
  /** The error code from exchanging `?code=` for a session. */
  exchangeCode?: string;
  isPasswordReset?: boolean;
  /** Came back from Google, not from one of our emails — so no talk of links. */
  isGoogle?: boolean;
}): CallbackError {
  if (input.isGoogle) return "google_failed";
  if (input.exchangeCode === "pkce_code_verifier_not_found") {
    return input.isPasswordReset ? "reset_other_browser" : "other_browser";
  }
  if (input.exchangeCode) return "verification_failed";
  // An expired or already-used link comes back with no code and this reason.
  return input.supabaseCode === "otp_expired" ? "verification_failed" : "missing_code";
}
