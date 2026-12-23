import { lt, sql } from "drizzle-orm";
import { headers } from "next/headers";
import { after } from "next/server";
import { db, schema } from "@/lib/db";
import { alertAdminSuspiciousActivity } from "@/lib/security/alert-admin";

const { rateLimitAttempts } = schema;

export interface RateLimitOptions {
  maxAttempts: number;
  windowSeconds: number;
  // Human-readable label for the admin alert email fired the moment this
  // limit is actually breached (see checkRateLimit). Omit to rate-limit
  // silently with no alert — used for the lower-stakes limits below.
  alertLabel?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
}

// Named presets so every call site agrees on the same numbers instead of
// picking its own — tune here, not at each call site.
export const RATE_LIMITS = {
  // Two limits stack on login/OTP: by-email (stops someone hammering one
  // victim's account) and by-IP (stops one attacker spraying many emails).
  // The by-IP numbers here are roomy on purpose: Indian mobile networks put
  // many customers behind one address, so a tight one locks out strangers who
  // share it. The per-email and per-number limits do the real guarding.
  loginByEmail: { maxAttempts: 10, windowSeconds: 15 * 60, alertLabel: "Repeated failed logins for one account" },
  loginByIp: { maxAttempts: 40, windowSeconds: 15 * 60, alertLabel: "Repeated login attempts from one connection" },
  otpByEmail: { maxAttempts: 5, windowSeconds: 15 * 60, alertLabel: "Repeated OTP requests for one email" },
  otpByIp: { maxAttempts: 30, windowSeconds: 15 * 60, alertLabel: "Repeated OTP requests from one connection" },
  // Separate from otpByEmail/otpByIp above: those throttle *requesting* a
  // new code, this throttles *guessing* the code once one's outstanding —
  // without this, an attacker who knows a target's email could brute-force
  // the 6-digit space against a single still-valid code with no limit at
  // all, since sendEmailOtp's own limit only bounds how often a fresh code
  // can be requested.
  otpVerifyByEmail: { maxAttempts: 10, windowSeconds: 15 * 60, alertLabel: "Repeated OTP verification failures for one account" },
  otpVerifyByIp: { maxAttempts: 40, windowSeconds: 15 * 60, alertLabel: "Repeated OTP verification attempts from one connection" },
  // Raised 5 → 30 (2026-07-29): 5/hour genuinely blocked real customers —
  // Indian mobile carriers commonly put many distinct subscribers behind one
  // shared/CGNAT public IP, so "5 signups from one IP in an hour" is a normal
  // traffic pattern here, not abuse. Confirmed live: one IP legitimately hit
  // 54 signup attempts in ~15 minutes during a real customer-reported outage
  // (compounded by a separate, since-fixed Supabase email-quota issue that
  // was causing repeated retries) — 5 was never going to hold under real
  // demand from a shared connection.
  signupByIp: { maxAttempts: 30, windowSeconds: 60 * 60 },
  // Password-reset requests and confirmation-email resends both trigger a
  // real outbound email, so they get the same numbers as otpByEmail/otpByIp
  // (the other "make the server send an email" actions). No alertLabel —
  // same lower-stakes reasoning as signupByIp: annoying, not account-takeover.
  resetRequestByEmail: { maxAttempts: 5, windowSeconds: 15 * 60 },
  resetRequestByIp: { maxAttempts: 30, windowSeconds: 15 * 60 },
  confirmResendByEmail: { maxAttempts: 5, windowSeconds: 15 * 60 },
  confirmResendByIp: { maxAttempts: 30, windowSeconds: 15 * 60 },
  couponApplyByIp: { maxAttempts: 40, windowSeconds: 10 * 60 },
  couponCheckoutByCustomer: { maxAttempts: 20, windowSeconds: 10 * 60 },
  // Mobile-number (SMS OTP) login. Every send costs real money and every
  // verify is a guess at someone's account, so these are tighter than the
  // email equivalents: per number (stops one victim being SMS-bombed or
  // guessed at), a per-number DAILY cap (a slow drip stays bounded), and per
  // IP (one attacker probing many numbers) over 15 minutes AND over a day.
  // Sign-in texts ANY valid Indian mobile (a first-time visitor has no account
  // yet), so the cost exposure is bounded by these plus the global daily
  // budget below — which is the hard ceiling, and is sized well above real
  // use (a small shop sees tens of sign-ins a day) so it is a tripwire for
  // abuse rather than something customers run into.
  phoneOtpSendByPhone: { maxAttempts: 5, windowSeconds: 15 * 60, alertLabel: "Repeated mobile-login code requests for one number" },
  phoneOtpSendByPhoneDaily: { maxAttempts: 10, windowSeconds: 24 * 60 * 60 },
  phoneOtpSendByIp: { maxAttempts: 30, windowSeconds: 15 * 60, alertLabel: "Repeated mobile-login code requests from one connection" },
  phoneOtpSendByIpDaily: { maxAttempts: 100, windowSeconds: 24 * 60 * 60 },
  phoneOtpVerifyByPhone: { maxAttempts: 10, windowSeconds: 15 * 60, alertLabel: "Repeated mobile-login code failures for one number" },
  phoneOtpVerifyByIp: { maxAttempts: 60, windowSeconds: 15 * 60, alertLabel: "Repeated mobile-login code attempts from one connection" },
  // Every mobile-login SMS the whole site sends in a day. Hitting this means
  // something is wrong (or being abused), so it stops sending and emails the
  // admins once; customers fall back to email or Google until the day rolls.
  phoneOtpSendGlobalDaily: { maxAttempts: 1000, windowSeconds: 24 * 60 * 60, alertLabel: "Daily mobile-login SMS budget reached — sending paused" },
  // "Add my number to my account" is the one place a signed-in customer can
  // make us text a number they typed in, so it is bounded three more ways: per
  // account per day, and its own site-wide budget (kept apart from the sign-in
  // budget above so abuse of one can never lock customers out of the other).
  phoneLinkSendByCustomerDaily: { maxAttempts: 5, windowSeconds: 24 * 60 * 60 },
  phoneLinkSendGlobalDaily: { maxAttempts: 100, windowSeconds: 24 * 60 * 60, alertLabel: "Daily 'add mobile number' SMS budget reached — sending paused" },
} as const satisfies Record<string, RateLimitOptions>;

/**
 * Fixed-window rate limiter backed by Postgres (see schema comment on
 * rateLimitAttempts for why not an in-memory counter). Checking a key
 * increments its current window's row; the window is `windowSeconds` wide,
 * starting at the epoch (so every caller's window boundaries line up).
 *
 * Fixed windows can technically allow up to ~2x the limit right at a window
 * boundary (e.g. maxAttempts at 14:59:59 + maxAttempts at 15:00:00) — an
 * accepted tradeoff for the simplicity of not needing a sliding-window log
 * table. This is a deterrent against sustained brute-force, not a hard
 * mathematical cap.
 *
 * Fails OPEN on any DB error (logged, not thrown) — a rate-limit check
 * hiccuping should never itself lock out a legitimate customer. This is
 * different from e.g. webhook signature verification, which must fail
 * closed: this is a mitigation layer, not the actual security boundary.
 *
 * When `opts.alertLabel` is set, crossing the limit emails every admin —
 * exactly once per (key, window), at the precise request that pushes the
 * count from allowed to over-limit (count === maxAttempts + 1), not on
 * every subsequent blocked request in the same window. Otherwise a
 * sustained attacker retrying against an already-tripped limit would
 * flood the admin's inbox with one email per request. The send itself is
 * scheduled via Next's `after()` rather than awaited or fired-and-forgotten,
 * so it can't get cut off by the serverless instance freezing right after
 * the response goes out, without adding the email's latency to every
 * caller's response time. Every call site is a server action invoked from
 * within a real request (login/signup/OTP forms, coupon apply), which is a
 * valid `after()` context.
 */
export async function checkRateLimit(
  key: string,
  opts: RateLimitOptions,
): Promise<RateLimitResult> {
  try {
    const windowMs = opts.windowSeconds * 1000;
    const windowStart = new Date(Math.floor(Date.now() / windowMs) * windowMs);

    const [row] = await db
      .insert(rateLimitAttempts)
      .values({ rateKey: key, windowStart, count: 1 })
      .onConflictDoUpdate({
        target: [rateLimitAttempts.rateKey, rateLimitAttempts.windowStart],
        set: { count: sql`${rateLimitAttempts.count} + 1` },
      })
      .returning({ count: rateLimitAttempts.count });

    const count = row?.count ?? 1;

    if (opts.alertLabel && count === opts.maxAttempts + 1) {
      // Scheduled via `after()` rather than fired-and-forgotten: on Vercel's
      // serverless runtime, the function instance is free to freeze the
      // moment the response is sent, and a bare `.catch()` with no `await`
      // has no guarantee the in-flight Resend call survives that — it can
      // be silently dropped mid-request with nothing logged, since the
      // process was frozen, not errored. `after()` keeps the response fast
      // (the alert doesn't block it) while guaranteeing Next keeps the
      // instance alive until this callback actually settles.
      after(() =>
        alertAdminSuspiciousActivity({
          event: opts.alertLabel!,
          detail: `Rate limit exceeded for "${key}" — ${count} attempts within ${Math.round(opts.windowSeconds / 60)} minute(s) (limit: ${opts.maxAttempts}).`,
        }).catch((err) => console.error("[rate-limit] alert failed:", err)),
      );
    }

    return {
      allowed: count <= opts.maxAttempts,
      remaining: Math.max(0, opts.maxAttempts - count),
    };
  } catch (err) {
    console.error(`[rate-limit] check failed for key "${key}", failing open:`, err);
    return { allowed: true, remaining: opts.maxAttempts };
  }
}

/**
 * Best-effort client IP from Vercel's forwarding headers. Returns "unknown"
 * outside of a real request context (e.g. local scripts) — callers should
 * treat that as its own bucket, not skip limiting entirely.
 */
export async function getClientIp(): Promise<string> {
  const h = await headers();
  const forwardedFor = h.get("x-forwarded-for");
  if (forwardedFor) return forwardedFor.split(",")[0].trim();
  return h.get("x-real-ip") ?? "unknown";
}

/**
 * Deletes rate-limit rows old enough that no in-flight window could still
 * reference them. Called from the daily cron (app/api/cron/cleanup-orders)
 * — every window here is at most a day wide (see RATE_LIMITS), and a window's
 * row starts no earlier than its own width ago, so a 24h cutoff never deletes
 * a row whose window is still open.
 */
export async function cleanupOldRateLimitAttempts(olderThanHours = 24): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
  const deleted = await db
    .delete(schema.rateLimitAttempts)
    .where(lt(schema.rateLimitAttempts.windowStart, cutoff))
    .returning({ id: schema.rateLimitAttempts.id });
  return deleted.length;
}
