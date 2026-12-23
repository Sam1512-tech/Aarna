"use server";

/**
 * Second half of first-time mobile sign-in (and of creating an account with a
 * number): "now add your email".
 *
 * The visitor has just typed a correct SMS code for a number that no account has
 * linked (lib/actions/phone-auth.ts), so this browser holds a short-lived signed
 * "number proven" cookie. Here they give an email, we mail it a code, and typing
 * that code does three things in ONE server action:
 *
 *   1. signs them in as the account that email belongs to — an existing
 *      customer gets their past orders back; a new email gets a new account with
 *      a verified email, but only when the Create account page asked for that
 *      (sendEmailCodeForPhone's "signup" mode) — on Sign in an email with no
 *      account is refused before any code is sent;
 *   2. reads the proven number from the cookie — never from anything the
 *      browser sends, so a proof for one number can't be spent on another;
 *   3. links that number to the account that email code just signed in.
 *
 * Doing 1–3 together is the safety property: the proof is only ever spent on the
 * account whose email code was verified in the same breath, so it can't be
 * attached to a different account by calling something else later. "That
 * account" is the user id Supabase returned for the code just verified — never
 * "whoever the cookies say is signed in", which could be an older session. Both proofs
 * are needed — the SIM (SMS) and the inbox (email) — so a gift recipient, a
 * relative whose number was typed on an order, or the new holder of a recycled
 * number can't get into the buyer's account.
 *
 * Admin accounts still sign in by email (that is plain email sign-in) but are
 * never linked to a number — a SIM swap must not become admin access.
 *
 * "use server" files may only export async functions.
 */

import { cookies } from "next/headers";
import { sendEmailOtp, verifyEmailOtp } from "@/lib/actions/auth";
import { maskIndianMobile, type PhoneLoginResult } from "@/lib/auth/phone-format";
import { errorTag, getPhoneLoginConfig } from "@/lib/auth/phone";
import { notifyPhoneMoved } from "@/lib/auth/phone-moved";
import { PHONE_PROOF_COOKIE, readPhoneProof } from "@/lib/auth/phone-proof";
import { isAdminAccount, saveVerifiedPhone } from "@/lib/db/queries/phone-login";

const MESSAGES = {
  unavailable: "Mobile sign-in isn't available right now. Please use your email or Google.",
  proof_expired:
    "That took a little too long, so we need to check your number again. Please start again from your mobile number.",
} as const;

function fail(code: keyof typeof MESSAGES): PhoneLoginResult {
  return { ok: false, code, message: MESSAGES[code] };
}

/** The number this browser proved, or null (no cookie, tampered, signed with another secret, or expired). */
async function provenPhone(secret: string): Promise<string | null> {
  const cookieStore = await cookies();
  return readPhoneProof(secret, cookieStore.get(PHONE_PROOF_COOKIE)?.value);
}

/**
 * "Add your email" — mails a sign-in code to it. Only offered once this browser
 * has proved a number, so a stale tab is told to start again now rather than
 * after the person has fetched and typed an email code.
 *
 * `mode` is which screen is asking. "signin" (the default — anything but the
 * exact string "signup") never creates an account: an email nobody has
 * registered comes back as `no_account` and nothing is sent. "signup" (the
 * Create account screen) lets a new email become a new account.
 */
export async function sendEmailCodeForPhone(
  email: string,
  mode: "signin" | "signup" = "signin",
): Promise<PhoneLoginResult> {
  try {
    const config = getPhoneLoginConfig();
    if (!config) return fail("unavailable");
    if (!(await provenPhone(config.otpSecret))) return fail("proof_expired");

    // The ordinary email sign-in code: same rate limits.
    const sent = await sendEmailOtp(email, { createAccount: mode === "signup" });
    if (!sent.ok) {
      return {
        ok: false,
        code: sent.code === "no_account" ? "no_account" : "error",
        message: sent.message,
      };
    }
    return { ok: true, message: sent.message };
  } catch (err) {
    console.error("[phone-email-link] sendEmailCodeForPhone error:", errorTag(err));
    return { ok: false, code: "error", message: "Something went wrong. Please try again." };
  }
}

export interface VerifyEmailAndLinkPhoneInput {
  email: string;
  code: string;
  /**
   * Create account only: the name to give a BRAND-NEW account. Ignored when the
   * email already has an account (its row is never overwritten). Trimmed and
   * capped here — it is typed in, so it is not trusted.
   */
  fullName?: string;
}

/** A typed-in name, or undefined when there is nothing usable (column is 160 chars; stay well inside). */
function cleanFullName(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.replace(/\s+/g, " ").trim().slice(0, 100);
  return name.length >= 2 ? name : undefined;
}

/**
 * "Here's the email code" — signs in as that email's account and links the
 * number this browser proved to it (see the file header for why together).
 *
 * `linked: false` on an `ok` result means they ARE signed in but the number
 * wasn't saved (an admin account, or a hiccup saving it) — the caller sends them
 * to Your profile, where the same number can be added in a moment.
 */
export async function verifyEmailAndLinkPhone(
  input: VerifyEmailAndLinkPhoneInput,
): Promise<PhoneLoginResult> {
  try {
    const config = getPhoneLoginConfig();
    if (!config) return fail("unavailable");

    // Check the proof BEFORE spending the email code: if it has lapsed, the
    // person is told to start over without having signed in half-way.
    const phone = await provenPhone(config.otpSecret);
    if (!phone) return fail("proof_expired");

    // The ordinary email-code sign-in: rate limits, session, customers row and
    // guest-cart merge all happen exactly as they do on /login.
    const verified = await verifyEmailOtp({
      email: input.email,
      code: input.code,
      fullName: cleanFullName(input.fullName),
    });
    if (!verified.ok) return { ok: false, code: "bad_code", message: verified.message };

    // Signed in. Who as? — the account Supabase just verified the email code
    // for (verifyEmailOtp also made sure its customers row exists).
    const cookieStore = await cookies();
    // The proof is single-use: spent (or deliberately not spent) right here.
    cookieStore.delete(PHONE_PROOF_COOKIE);
    const customerId = verified.userId;
    if (!customerId) {
      console.error("[phone-email-link] email code verified but no account id came back");
      return { ok: true, linked: false };
    }

    if (await isAdminAccount(customerId, verified.email ?? input.email)) {
      return { ok: true, linked: false };
    }

    try {
      // Whoever proves a number now owns it — the same "latest proof wins" rule
      // as the profile flow. This person proved the SIM a few minutes ago AND
      // the inbox just now, so an older link to someone else gives way — and
      // that account's owner is told by email.
      const previous = await saveVerifiedPhone(customerId, phone);
      notifyPhoneMoved(previous, phone);
    } catch (err) {
      console.error("[phone-email-link] could not save the verified number:", errorTag(err));
      return { ok: true, linked: false };
    }

    return { ok: true, linked: true, maskedPhone: maskIndianMobile(phone) };
  } catch (err) {
    console.error("[phone-email-link] verifyEmailAndLinkPhone error:", errorTag(err));
    return { ok: false, code: "error", message: "Something went wrong. Please try again." };
  }
}
