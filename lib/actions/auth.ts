"use server";

import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { db, schema } from "@/lib/db";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { mergeGuestCartOnLogin } from "@/lib/actions/cart";
import { ActionError } from "@/lib/action-error";
import { checkRateLimit, getClientIp, RATE_LIMITS } from "@/lib/security/rate-limit";
import { findCustomerForAuthUser } from "@/lib/db/queries/customer-lookup";
import {
  AFTER_CONFIRM_COOKIE,
  AFTER_CONFIRM_PATH,
  AFTER_CONFIRM_SECONDS,
  RESET_SENT_COOKIE,
  RESET_SENT_SECONDS,
} from "@/lib/auth/cookies";
import { safeRedirectPath } from "@/lib/safe-redirect";

const TOO_MANY_ATTEMPTS = "Too many attempts — please wait a few minutes and try again.";

const { customers, admins } = schema;

export interface SignupInput {
  email: string;
  password: string;
  fullName: string;
  phone?: string;
  /** Where they were heading, e.g. /checkout — used once the email is confirmed. */
  next?: string;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface AuthResult {
  ok: boolean;
  message?: string;
  /** True when signup succeeded but no session was issued (email confirmation
   *  required) — the caller should show `message` in place rather than
   *  navigating to a protected page, which would just bounce back to /login. */
  requiresEmailConfirmation?: boolean;
  /** Machine-readable failure reason for the cases where the UI offers a
   *  recovery action (e.g. "email_not_confirmed" → show a resend button).
   *  Matching on `message` text would break the moment copy changes. */
  code?: "email_not_confirmed" | "no_account";
  /** Set only by `verifyEmailOtp` on success: the account whose email code was
   *  just verified, taken from Supabase's own answer to that verification — NOT
   *  read back from the session cookies. Callers that must act on exactly that
   *  account (mobile sign-in's "link this number to the email just proved")
   *  use these instead of asking "who is signed in?", which could be a
   *  different, older session. */
  userId?: string;
  email?: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Leaves this browser a short-lived note; a failure only loses a convenience. */
async function rememberInBrowser(name: string, value: string, maxAge: number, path = "/") {
  try {
    (await cookies()).set(name, value, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge,
      path,
    });
  } catch (err) {
    console.error(`[auth] couldn't set ${name}:`, err);
  }
}

/** Supabase's "one email a minute per address" refusal. */
function isMailCooldown(error: { message: string }): boolean {
  return /only request this after/i.test(error.message);
}

function passwordPolicyError(password: string): string | null {
  if (password.length < 8) return "Password must be at least 8 characters";
  return null;
}

// ── Public actions ───────────────────────────────────────────────────────────

export async function signup(input: SignupInput): Promise<AuthResult> {
  const email = normalizeEmail(input.email);
  const fullName = input.fullName.trim();

  if (!email || !fullName) {
    return { ok: false, message: "Name and email are required" };
  }
  const passErr = passwordPolicyError(input.password);
  if (passErr) return { ok: false, message: passErr };

  const ip = await getClientIp();
  const { allowed } = await checkRateLimit(`signup:ip:${ip}`, RATE_LIMITS.signupByIp);
  if (!allowed) {
    return { ok: false, message: "Too many accounts created from this connection — please try again later." };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.signUp({
    email,
    password: input.password,
    options: {
      data: { full_name: fullName, phone: input.phone ?? null },
      emailRedirectTo: `${process.env.NEXT_PUBLIC_APP_URL}/auth/callback`,
    },
  });

  if (error) return { ok: false, message: error.message };
  if (!data.user) return { ok: false, message: "Signup failed — please try again" };

  // Mirror the Supabase auth user into our customers table.
  // Using onConflictDoNothing in case the user re-signs-up (e.g., didn't verify first time).
  //
  // NOT when the email is already registered: Supabase then answers with a
  // throw-away user (a random id, `identities: []`) so the reply doesn't reveal
  // that the email exists. Mirroring that fake id used to leave a customers row
  // that no auth account owns — and when the real account had no row yet, the
  // person was then signed in but treated as signed out for good (see
  // lib/db/queries/customer-lookup.ts). The reply below stays the same either way.
  if (data.user.identities?.length !== 0) {
    await db
      .insert(customers)
      .values({
        id: data.user.id,
        email,
        fullName,
        phone: input.phone ?? null,
      })
      .onConflictDoNothing();
  }

  // The confirmation link has to come back to a fixed address, so where they were
  // heading is kept here instead of in the link.
  if (!data.session) {
    await rememberInBrowser(
      AFTER_CONFIRM_COOKIE,
      safeRedirectPath(input.next, "/account"),
      AFTER_CONFIRM_SECONDS,
      AFTER_CONFIRM_PATH,
    );
  }

  return {
    ok: true,
    message: "Check your inbox — we've sent you a verification email.",
    requiresEmailConfirmation: !data.session,
  };
}

export async function login(input: LoginInput): Promise<AuthResult> {
  const email = normalizeEmail(input.email);

  const ip = await getClientIp();
  const [byEmail, byIp] = await Promise.all([
    checkRateLimit(`login:email:${email}`, RATE_LIMITS.loginByEmail),
    checkRateLimit(`login:ip:${ip}`, RATE_LIMITS.loginByIp),
  ]);
  if (!byEmail.allowed || !byIp.allowed) {
    return { ok: false, message: TOO_MANY_ATTEMPTS };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password: input.password,
  });

  if (error) {
    // Surface the specific unconfirmed-email case (doesn't leak anything
    // beyond what submitting this exact email+password already implies);
    // otherwise stay generic so we don't leak whether the email exists.
    if (error.code === "email_not_confirmed") {
      return {
        ok: false,
        code: "email_not_confirmed",
        message: "Please confirm your email first — check your inbox for the verification link.",
      };
    }
    return { ok: false, message: "Invalid email or password" };
  }
  if (!data.user) return { ok: false, message: "Login failed" };

  // Defensive: if customer row was never created (edge case from older accounts), create it now.
  // The session already exists, so a failed write here must not report the
  // sign-in as failed — getCurrentCustomer() creates a missing row on the next
  // page load anyway.
  try {
    await db
      .insert(customers)
      .values({
        id: data.user.id,
        email,
        fullName: (data.user.user_metadata?.full_name as string) ?? "",
      })
      .onConflictDoNothing();
  } catch (err) {
    console.error("[auth] login: customers mirror failed (self-heals on next load):", err);
  }

  // Merge guest cart from cookie into the user's cart
  await mergeGuestCartOnLogin().catch(() => {
    // Cart merge failure shouldn't block login
  });

  return { ok: true };
}

export async function logout(): Promise<void> {
  const supabase = await createSupabaseServerClient();
  // scope: "local" signs out only this device/browser. Supabase's default is
  // "global", which revokes every session the user has — signing out on a
  // phone would silently log them out on their laptop too, which no
  // mainstream store does. A future "sign out everywhere" control is the
  // right home for global scope.
  await supabase.auth.signOut({ scope: "local" });
}

export async function requestPasswordReset(email: string): Promise<AuthResult> {
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, message: "Email is required" };

  // Every other email-triggering action (login, OTP send, signup) is
  // rate-limited — this one previously wasn't, leaving reset-email spam as
  // the one unthrottled way to bombard an address. Returning the explicit
  // "too many" message (rather than pretending a send happened) leaks
  // nothing about whether the email is registered — the limit trips purely
  // on request volume.
  const ip = await getClientIp();
  const [byEmail, byIp] = await Promise.all([
    checkRateLimit(`reset:email:${normalized}`, RATE_LIMITS.resetRequestByEmail),
    checkRateLimit(`reset:ip:${ip}`, RATE_LIMITS.resetRequestByIp),
  ]);
  if (!byEmail.allowed || !byIp.allowed) {
    return { ok: false, message: TOO_MANY_ATTEMPTS };
  }

  // The email itself links to /auth/confirm (app/api/auth/email-hook/route.ts);
  // this address is where Supabase's own link, the fallback, comes back to.
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.resetPasswordForEmail(normalized, {
    redirectTo: `${process.env.NEXT_PUBLIC_APP_URL}/auth/callback?next=/reset-password`,
  });

  const sent: AuthResult = {
    ok: true,
    message: "If that email is registered, we've sent a reset link. Please check your inbox.",
  };

  // An unknown email is not an error to Supabase, so an error means a real one
  // wasn't sent — saying "check your inbox" left people waiting for nothing.
  if (error) {
    if (isMailCooldown(error)) {
      const justAsked = (await cookies()).get(RESET_SENT_COOKIE)?.value === normalized;
      return justAsked
        ? sent
        : { ok: false, message: "We emailed you a moment ago. Please wait a minute and try again." };
    }
    console.error("[auth] reset password error:", error.code, error.message);
    return {
      ok: false,
      message: "We couldn't send the reset link just now. Please wait a minute and try again.",
    };
  }

  await rememberInBrowser(RESET_SENT_COOKIE, normalized, RESET_SENT_SECONDS);
  return sent;
}

/**
 * Re-sends the signup confirmation email for an account that exists but was
 * never verified. Called from the login form (when Supabase rejects with
 * email_not_confirmed) and from the post-signup "check your inbox" panel —
 * previously both were dead ends if the first email was lost to spam or
 * expired.
 *
 * Always returns a generic ok — Supabase errors here ("already confirmed",
 * unknown email) are exactly the ones that would leak whether an email is
 * registered, so they're logged server-side and never surfaced.
 */
export async function resendSignupConfirmation(email: string): Promise<AuthResult> {
  const normalized = normalizeEmail(email);
  if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    return { ok: false, message: "Please enter a valid email" };
  }

  const ip = await getClientIp();
  const [byEmail, byIp] = await Promise.all([
    checkRateLimit(`confirm-resend:email:${normalized}`, RATE_LIMITS.confirmResendByEmail),
    checkRateLimit(`confirm-resend:ip:${ip}`, RATE_LIMITS.confirmResendByIp),
  ]);
  if (!byEmail.allowed || !byIp.allowed) {
    return { ok: false, message: TOO_MANY_ATTEMPTS };
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.resend({
    type: "signup",
    email: normalized,
    options: {
      emailRedirectTo: `${process.env.NEXT_PUBLIC_APP_URL}/auth/callback`,
    },
  });

  if (error) {
    console.error("[auth] resendSignupConfirmation error:", error.message);
  }

  return {
    ok: true,
    message:
      "If this email has an unverified account, we've sent a fresh verification link.",
  };
}

export async function updatePassword(newPassword: string): Promise<AuthResult> {
  const passErr = passwordPolicyError(newPassword);
  if (passErr) return { ok: false, message: passErr };

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.updateUser({ password: newPassword });

  if (error) {
    // No active session (link expired, already used, or too much time passed
    // since the recovery redirect) — Supabase's raw "Auth session missing!"
    // means nothing to a customer; point them back to request a fresh link.
    if (/session/i.test(error.message)) {
      return {
        ok: false,
        message: "This reset link has expired. Please request a new one.",
      };
    }
    return { ok: false, message: error.message };
  }
  return { ok: true, message: "Password updated" };
}

export async function getCurrentCustomer() {
  const supabase = await createSupabaseServerClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) return null;

  // By id, or — for a row whose id was never this auth user's — by the same
  // confirmed email (see lib/db/queries/customer-lookup.ts).
  const found = await findCustomerForAuthUser(data.user);
  if (found) return found;

  // Self-heal: a valid Supabase session with no customers row means some
  // sign-in path failed to mirror the auth user (the exact bug that silently
  // broke every first-time Google sign-in until Jul 24 — each entry path had
  // to remember to create the row, and one didn't). Creating it lazily here
  // makes the whole class impossible: any future auth path that forgets the
  // mirror gets repaired on the very next page load instead of rendering the
  // user as signed out. onConflictDoNothing keeps a concurrent create (or an
  // email collision from a divergent legacy row) a no-op — in that case the
  // re-select below simply returns whatever exists, same as before.
  try {
    await db
      .insert(customers)
      .values({
        id: data.user.id,
        email: data.user.email ?? "",
        fullName: (data.user.user_metadata?.full_name as string) ?? "",
      })
      .onConflictDoNothing();
  } catch (err) {
    console.error("[auth] getCurrentCustomer self-heal insert failed:", err);
    return null;
  }

  return findCustomerForAuthUser(data.user);
}

/**
 * Returns the current admin row, or null if not logged in or not an admin.
 */
export async function getCurrentAdmin() {
  const supabase = await createSupabaseServerClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) return null;

  const admin = await db
    .select()
    .from(admins)
    .where(eq(admins.id, data.user.id))
    .limit(1);

  return admin[0] ?? null;
}

/**
 * Throws if the current user is not an admin. Use in admin server actions:
 *
 *   export async function createCategory(...) {
 *     await requireAdmin();
 *     // ...
 *   }
 */
export async function requireAdmin() {
  const admin = await getCurrentAdmin();
  if (!admin) throw new ActionError("Unauthorized — admin access required");
  return admin;
}

// ── Email OTP flow ───────────────────────────────────────────────────────────

/**
 * Sends a one-time login code to the given email. Uses Supabase Auth's OTP
 * (magic-link with `otp` type — Supabase emails the 6-digit code, not a link,
 * when configured in the dashboard).
 *
 * SIGNING IN never creates an account. With the default (`createAccount`
 * false) an email nobody has registered gets `{ ok: false, code: "no_account" }`
 * — no code is sent and no account is made — so the sign-in screens can send a
 * first-time visitor to "Create account" instead. Only the Create account
 * screens pass `createAccount: true`, which lets Supabase make the account (the
 * caller's `verifyEmailOtp` step then mirrors it into our customers table).
 *
 * This is a screen-level rule, not a security boundary: anyone can reach the
 * create path from /signup. It deliberately says whether an email is registered
 * (the product asked for "no account — create one first"); the per-email and
 * per-IP limits below are what bound how fast that can be probed.
 */
export async function sendEmailOtp(
  email: string,
  options?: { createAccount?: boolean },
): Promise<AuthResult> {
  // Strictly `true` — anything else a caller (or a hand-made request) sends
  // means "don't create".
  const createAccount = options?.createAccount === true;
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, message: "Email is required" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    return { ok: false, message: "Please enter a valid email" };
  }

  const ip = await getClientIp();
  const [byEmail, byIp] = await Promise.all([
    checkRateLimit(`otp:email:${normalized}`, RATE_LIMITS.otpByEmail),
    checkRateLimit(`otp:ip:${ip}`, RATE_LIMITS.otpByIp),
  ]);
  if (!byEmail.allowed || !byIp.allowed) {
    return { ok: false, message: TOO_MANY_ATTEMPTS };
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.signInWithOtp({
    email: normalized,
    options: {
      shouldCreateUser: createAccount,
    },
  });

  if (error) {
    // Supabase's answer for an unknown email when account creation is off
    // (422 "otp_disabled" — confirmed against the live project: nothing is
    // sent and nothing is created).
    if (!createAccount && error.code === "otp_disabled") {
      return {
        ok: false,
        code: "no_account",
        message: "We couldn't find an Aarna account with that email. Create an account first.",
      };
    }
    // Supabase mails one address at most once a minute. Refused for that reason,
    // the code it sent moments ago still works, so carry on to the code step —
    // unless what was sent moments ago was a password reset, which has no code.
    if (isMailCooldown(error)) {
      if ((await cookies()).get(RESET_SENT_COOKIE)?.value === normalized) {
        return {
          ok: false,
          message:
            "We've just emailed you a password reset link. To get a code instead, please wait a minute and try again.",
        };
      }
      return { ok: true, message: "We sent you a code a moment ago — please use that one." };
    }
    console.error("[auth] sendEmailOtp error:", error.code, error.message);
    // Nothing was sent, so say so. This used to answer "check your inbox" to
    // hide whether the email is registered, which left people waiting for a code
    // that never came; the no-account answer above already says that openly.
    return {
      ok: false,
      message: "We couldn't send the code just now. Please wait a minute and try again.",
    };
  }

  return { ok: true, message: "Check your inbox — we've sent you a login code." };
}

export interface VerifyEmailOtpInput {
  email: string;
  code: string;
  /** Optional — only used when creating a new customer on first-time verify */
  fullName?: string;
}

/**
 * Verifies the OTP code the user typed. On success:
 *  - Supabase auth session is established (cookies set via SSR client)
 *  - customer row is created if this is a first-time login
 *  - guest cart is merged into the user's cart
 */
export async function verifyEmailOtp(input: VerifyEmailOtpInput): Promise<AuthResult> {
  const email = normalizeEmail(input.email);
  const code = input.code.trim();

  if (!email || !code) {
    return { ok: false, message: "Email and code are required" };
  }
  if (!/^\d{6}$/.test(code)) {
    return { ok: false, message: "Enter the 6-digit code" };
  }

  const ip = await getClientIp();
  const [byEmail, byIp] = await Promise.all([
    checkRateLimit(`otp-verify:email:${email}`, RATE_LIMITS.otpVerifyByEmail),
    checkRateLimit(`otp-verify:ip:${ip}`, RATE_LIMITS.otpVerifyByIp),
  ]);
  if (!byEmail.allowed || !byIp.allowed) {
    return { ok: false, message: TOO_MANY_ATTEMPTS };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.verifyOtp({
    email,
    token: code,
    type: "email",
  });

  if (error || !data.user) {
    return { ok: false, message: "Invalid or expired code" };
  }

  // Mirror the auth user into customers on first verify. onConflictDoNothing
  // makes re-logins a no-op. The code is already spent and the session exists,
  // so a failed write must not report this as a failed sign-in — the row is
  // created on the next page load (getCurrentCustomer).
  try {
    await db
      .insert(customers)
      .values({
        id: data.user.id,
        email,
        fullName: input.fullName?.trim() || (data.user.user_metadata?.full_name as string) || "",
      })
      .onConflictDoNothing();
  } catch (err) {
    console.error("[auth] verifyEmailOtp: customers mirror failed (self-heals on next load):", err);
  }

  // Best-effort cart merge — don't block login on failure
  await mergeGuestCartOnLogin().catch(() => undefined);

  return { ok: true, userId: data.user.id, email: data.user.email ?? email };
}
