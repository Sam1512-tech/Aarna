"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Mail, Phone, User } from "lucide-react";
import { useEffect, useState } from "react";
import { OtpInput, SubmitButton } from "@/components/storefront/login-otp-view";
import { sendPhoneLoginOtp, verifyPhoneLoginOtp } from "@/lib/actions/phone-auth";
import { sendEmailCodeForPhone, verifyEmailAndLinkPhone } from "@/lib/actions/phone-email-link";
import { PHONE_OTP_LENGTH, normalizeIndianMobile } from "@/lib/auth/phone-format";
import { useCartCount } from "@/store/cart-count";

/**
 * phone  → type the mobile number
 * otp    → type the 6-digit SMS code
 * email  → (first time only) the number is verified but no account has it yet:
 *          add an email
 * emailOtp → type the 6-digit code mailed to that email
 */
type Step = "phone" | "otp" | "email" | "emailOtp";

const RESEND_SECONDS = 30;
/** Emails: Supabase mails one address at most once a minute, so an earlier resend sends nothing. */
const EMAIL_RESEND_SECONDS = 60;
const EMPTY_CODE = () => Array<string>(PHONE_OTP_LENGTH).fill("");

interface PhoneSignInProps {
  /** Where to land after a successful sign-in (already validated by the page). */
  nextPath: string;
  /**
   * Which page this is on. "signin" (the default) never makes an account: if the
   * email typed at the email step has none, the person is pointed to Create
   * account. "signup" (the Create account page) lets a new email become a new
   * account. Everything before the email step is identical — a number that is
   * already linked simply signs in either way.
   */
  mode?: "signin" | "signup";
}

/**
 * Sign in (or, with mode="signup", create an account) with a mobile number — the
 * "Mobile" tab of the sign-in page (components/storefront/login-view.tsx) and of
 * the Create account page (signup-view.tsx), which supply the page heading, the
 * tabs and the footer; this is only the form and its steps. A number that's
 * already linked to an account is two steps: number → SMS code. The first time
 * a number is used there are two more: add an email → type the code we mail it.
 * That email code is what ties the number to the right account (an existing
 * customer gets their past orders back; a new email becomes a new account) —
 * see lib/actions/phone-email-link.ts. The server decides, and says plainly,
 * when it can't sign a number in.
 */
export function PhoneSignIn({ nextPath, mode = "signin" }: PhoneSignInProps) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("phone");
  const [phone, setPhone] = useState("");
  const [maskedPhone, setMaskedPhone] = useState("");
  const [otp, setOtp] = useState<string[]>(EMPTY_CODE);
  const [email, setEmail] = useState("");
  // Create account only: a brand-new account needs a name (an existing email's
  // account keeps the name it already has — the server ignores this then).
  const [fullName, setFullName] = useState("");
  const [emailOtp, setEmailOtp] = useState<string[]>(EMPTY_CODE);
  const [error, setError] = useState<string | null>(null);
  // Sign-in only: the email typed has no account — offer "Create an account".
  const [noAccount, setNoAccount] = useState(false);
  const [pending, setPending] = useState(false);
  const [resendCountdown, setResendCountdown] = useState(0);

  const phoneIsValid = normalizeIndianMobile(phone) !== null;
  const emailIsValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const nameIsValid = mode !== "signup" || fullName.trim().length >= 2;
  const otpJoined = otp.join("");
  const otpIsValid = otpJoined.length === PHONE_OTP_LENGTH && /^\d+$/.test(otpJoined);
  const emailOtpJoined = emailOtp.join("");
  const emailOtpIsValid =
    emailOtpJoined.length === PHONE_OTP_LENGTH && /^\d+$/.test(emailOtpJoined);

  useEffect(() => {
    if (resendCountdown <= 0) return;
    const t = window.setTimeout(() => setResendCountdown((c) => c - 1), 1000);
    return () => window.clearTimeout(t);
  }, [resendCountdown]);

  function handlePhoneChange(value: string) {
    // Digits only; drop a pasted "+91" / leading "0" so the box always holds
    // the bare 10-digit number.
    const digits = value
      .replace(/\D/g, "")
      .replace(/^(91|0)(?=\d{10}$)/, "")
      .slice(0, 10);
    setPhone(digits);
  }

  async function requestCode() {
    setError(null);
    setPending(true);
    try {
      const result = await sendPhoneLoginOtp(phone);
      if (!result.ok) {
        setError(result.message ?? "Couldn't send the code. Please try again.");
        return false;
      }
      setMaskedPhone(result.maskedPhone ?? "");
      setResendCountdown(RESEND_SECONDS);
      return true;
    } catch {
      setError("Couldn't send the code. Please try again.");
      return false;
    } finally {
      setPending(false);
    }
  }

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    if (!phoneIsValid || pending) return;
    if (await requestCode()) {
      setOtp(EMPTY_CODE());
      setStep("otp");
    }
  }

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    if (!otpIsValid || pending) return;
    setError(null);
    setPending(true);
    try {
      const result = await verifyPhoneLoginOtp({ phone, code: otpJoined });
      if (!result.ok) {
        setError(result.message ?? "That code didn't work. Please try again.");
        setOtp(EMPTY_CODE());
        setPending(false);
        return;
      }
      if (result.needsEmail) {
        // The number is proven but no account has it yet — ask for an email.
        setMaskedPhone(result.maskedPhone ?? maskedPhone);
        setResendCountdown(0);
        setPending(false);
        setStep("email");
        return;
      }
      // Signed in — keep the cart and continue (or wherever ?next= says).
      useCartCount.getState().invalidate();
      router.push(nextPath);
      router.refresh();
    } catch {
      setError("That code didn't work. Please try again.");
      setPending(false);
    }
  }

  async function handleResend() {
    if (resendCountdown > 0 || pending) return;
    if (await requestCode()) setOtp(EMPTY_CODE());
  }

  function changeNumber() {
    setStep("phone");
    setOtp(EMPTY_CODE());
    setEmailOtp(EMPTY_CODE());
    setError(null);
    setNoAccount(false);
    setResendCountdown(0);
  }

  /** The step-3 → step-4 hop, and the resend on step 4. Returns whether a code went out. */
  async function requestEmailCode() {
    setError(null);
    setNoAccount(false);
    setPending(true);
    try {
      const result = await sendEmailCodeForPhone(email, mode);
      if (!result.ok) {
        if (result.code === "proof_expired") {
          // The "number verified" step timed out — start over from the number.
          changeNumber();
        }
        if (result.code === "no_account") setNoAccount(true);
        setError(result.message ?? "Couldn't send the code. Please try again.");
        return false;
      }
      setResendCountdown(EMAIL_RESEND_SECONDS);
      return true;
    } catch {
      setError("Couldn't send the code. Please try again.");
      return false;
    } finally {
      setPending(false);
    }
  }

  async function handleSendEmailCode(e: React.FormEvent) {
    e.preventDefault();
    if (!emailIsValid || !nameIsValid || pending) return;
    if (await requestEmailCode()) {
      setEmailOtp(EMPTY_CODE());
      setStep("emailOtp");
    }
  }

  async function handleResendEmail() {
    if (resendCountdown > 0 || pending) return;
    if (await requestEmailCode()) setEmailOtp(EMPTY_CODE());
  }

  async function handleVerifyEmail(e: React.FormEvent) {
    e.preventDefault();
    if (!emailOtpIsValid || pending) return;
    setError(null);
    setPending(true);
    try {
      const result = await verifyEmailAndLinkPhone({
        email,
        code: emailOtpJoined,
        fullName: mode === "signup" ? fullName : undefined,
      });
      if (!result.ok) {
        if (result.code === "proof_expired") {
          changeNumber();
        } else {
          setEmailOtp(EMPTY_CODE());
        }
        setError(result.message ?? "That code didn't work. Please try again.");
        setPending(false);
        return;
      }
      // Signed in. If the number couldn't be saved (an admin account, or a
      // hiccup), the profile page is where it can be added again.
      useCartCount.getState().invalidate();
      router.push(result.linked === false ? "/account/profile" : nextPath);
      router.refresh();
    } catch {
      setError("That code didn't work. Please try again.");
      setPending(false);
    }
  }

  function changeEmail() {
    setStep("email");
    setEmailOtp(EMPTY_CODE());
    setError(null);
    setResendCountdown(0);
  }

  // Step headings sit under the page's own "Sign in" title; the first step needs
  // none — the tab it lives in already says what it is.
  const creating = mode === "signup";
  const heading =
    step === "otp"
      ? "Enter your code"
      : step === "email"
        ? creating
          ? "Add your email"
          : "Enter your email"
        : step === "emailOtp"
          ? "Check your email"
          : null;

  const intro =
    step === "phone"
      ? creating
        ? "Enter your mobile number — we'll text you a one-time code to set up your account."
        : "Enter your mobile number — we'll text you a one-time code."
      : step === "otp"
        ? `We sent a ${PHONE_OTP_LENGTH}-digit code to ${maskedPhone}.`
        : step === "email"
          ? creating
            ? `${maskedPhone} is verified. Add your email and we'll send a code to confirm it — you'll only do this once. If you've ordered with us before, use that email to see your past orders.`
            : `${maskedPhone} is verified. Enter the email of your Aarna account — the one you ordered or signed up with — and we'll send a code to confirm it. You'll only do this once.`
          : `We sent a ${PHONE_OTP_LENGTH}-digit code to ${email.trim()}.`;

  return (
    <div className="flex w-full flex-col items-center">
      {heading ? (
        <h2 className="font-display text-3xl uppercase leading-[1.06] tracking-[0.02em] text-maroon">
          {heading}
        </h2>
      ) : null}
      <p
        className={`max-w-xs break-words text-center text-sm leading-6 text-charcoal/60 ${
          heading ? "mt-3" : ""
        }`}
      >
        {intro}
      </p>

      {step === "phone" ? (
        <form onSubmit={handleSend} className="mt-6 w-full space-y-4" noValidate>
          <label className="block">
            <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
              Mobile number
            </span>
            <div className="mt-2 flex items-center gap-3 rounded-xl border border-cocoa/20 bg-cream px-4 py-3 transition duration-500 focus-within:border-cocoa">
              <Phone className="h-4 w-4 shrink-0 text-cocoa" aria-hidden="true" />
              <span className="text-base text-charcoal/60" aria-hidden="true">
                +91
              </span>
              <input
                type="tel"
                inputMode="numeric"
                autoComplete="tel-national"
                value={phone}
                onChange={(e) => handlePhoneChange(e.target.value)}
                placeholder="98765 43210"
                className="w-full bg-transparent text-base text-charcoal outline-none placeholder:text-charcoal/35"
                aria-label="Mobile number, 10 digits"
                autoFocus
              />
            </div>
          </label>

          <SubmitButton
            disabled={!phoneIsValid || pending}
            label={pending ? "Sending code…" : "Send code"}
          />

          {error ? (
            <p className="text-center text-xs leading-5 text-burnt-red" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      ) : step === "otp" ? (
        <form onSubmit={handleVerify} className="mt-6 w-full space-y-5" noValidate>
          <div>
            <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
              Verification code
            </span>
            <OtpInput
              value={otp}
              onChange={setOtp}
              onComplete={() => {
                // Wait for React to re-render with the last digit in place:
                // until then the button is still disabled and a click on it
                // does nothing. (A disabled button — i.e. while a request is
                // already in flight — ignores this too, so no double submit.)
                window.setTimeout(() => {
                  document.getElementById("phone-otp-form-submit")?.click();
                }, 0);
              }}
            />
          </div>

          <SubmitButton
            id="phone-otp-form-submit"
            disabled={!otpIsValid || pending}
            label={pending ? "Verifying…" : "Verify & continue"}
          />

          {error ? (
            <p className="text-center text-xs leading-5 text-burnt-red" role="alert">
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-between text-xs text-charcoal/55">
            <button type="button" onClick={changeNumber} className="soft-link">
              Change number
            </button>
            <button
              type="button"
              onClick={handleResend}
              disabled={resendCountdown > 0 || pending}
              className="soft-link disabled:opacity-50 disabled:hover:bg-[length:0_1px]"
            >
              {resendCountdown > 0 ? `resend in ${resendCountdown}s` : "Resend code"}
            </button>
          </div>
        </form>
      ) : step === "email" ? (
        <form onSubmit={handleSendEmailCode} className="mt-6 w-full space-y-4" noValidate>
          {mode === "signup" ? (
            <label className="block">
              <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
                Full name
              </span>
              <div className="mt-2 flex items-center gap-3 rounded-xl border border-cocoa/20 bg-cream px-4 py-3 transition duration-500 focus-within:border-cocoa">
                <User className="h-4 w-4 shrink-0 text-cocoa" aria-hidden="true" />
                <input
                  type="text"
                  autoComplete="name"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="How should we address you?"
                  className="w-full bg-transparent text-base text-charcoal outline-none placeholder:text-charcoal/35"
                  aria-label="Full name"
                  autoFocus
                />
              </div>
            </label>
          ) : null}

          <label className="block">
            <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
              Email address
            </span>
            <div className="mt-2 flex items-center gap-3 rounded-xl border border-cocoa/20 bg-cream px-4 py-3 transition duration-500 focus-within:border-cocoa">
              <Mail className="h-4 w-4 shrink-0 text-cocoa" aria-hidden="true" />
              <input
                type="email"
                inputMode="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full bg-transparent text-base text-charcoal outline-none placeholder:text-charcoal/35"
                aria-label="Email address"
                autoFocus={mode !== "signup"}
              />
            </div>
          </label>

          <SubmitButton
            disabled={!emailIsValid || !nameIsValid || pending}
            label={pending ? "Sending code…" : "Send code"}
          />

          {error ? (
            <p className="text-center text-xs leading-5 text-burnt-red" role="alert">
              {error}
            </p>
          ) : null}

          {noAccount ? (
            <p className="text-center text-xs text-charcoal/60">
              New to Aarna?{" "}
              <Link
                href={`/signup?method=mobile&next=${encodeURIComponent(nextPath)}`}
                className="soft-link text-cocoa"
              >
                Create an account
              </Link>
            </p>
          ) : null}
        </form>
      ) : (
        <form onSubmit={handleVerifyEmail} className="mt-6 w-full space-y-5" noValidate>
          <div>
            <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
              Email verification code
            </span>
            <OtpInput
              value={emailOtp}
              onChange={setEmailOtp}
              onComplete={() => {
                window.setTimeout(() => {
                  document.getElementById("phone-email-otp-form-submit")?.click();
                }, 0);
              }}
            />
          </div>

          <SubmitButton
            id="phone-email-otp-form-submit"
            disabled={!emailOtpIsValid || pending}
            label={pending ? "Verifying…" : mode === "signup" ? "Verify & create account" : "Verify & sign in"}
          />

          {error ? (
            <p className="text-center text-xs leading-5 text-burnt-red" role="alert">
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-between text-xs text-charcoal/55">
            <button type="button" onClick={changeEmail} className="soft-link">
              Change email
            </button>
            <button
              type="button"
              onClick={handleResendEmail}
              disabled={resendCountdown > 0 || pending}
              className="soft-link disabled:opacity-50 disabled:hover:bg-[length:0_1px]"
            >
              {resendCountdown > 0 ? `resend in ${resendCountdown}s` : "Resend code"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
