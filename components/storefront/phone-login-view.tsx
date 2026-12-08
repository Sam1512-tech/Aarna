"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Phone, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { OtpInput, SubmitButton } from "@/components/storefront/login-otp-view";
import { sendPhoneLoginOtp, verifyPhoneLoginOtp } from "@/lib/actions/phone-auth";
import { PHONE_OTP_LENGTH, normalizeIndianMobile } from "@/lib/auth/phone-format";

type Step = "phone" | "otp";

const RESEND_SECONDS = 30;

interface PhoneLoginViewProps {
  /** Where to land after a successful sign-in (already validated by the page). */
  nextPath: string;
}

/**
 * Sign in with a mobile number: enter the number → type the 6-digit SMS code.
 * Only for customers whose number is already on file — from a paid order, or
 * one they added and verified under Your profile. The server decides (and says
 * so plainly) when it can't sign a number in.
 */
export function PhoneLoginView({ nextPath }: PhoneLoginViewProps) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("phone");
  const [phone, setPhone] = useState("");
  const [maskedPhone, setMaskedPhone] = useState("");
  const [otp, setOtp] = useState<string[]>(Array(PHONE_OTP_LENGTH).fill(""));
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [resendCountdown, setResendCountdown] = useState(0);

  const phoneIsValid = normalizeIndianMobile(phone) !== null;
  const otpJoined = otp.join("");
  const otpIsValid = otpJoined.length === PHONE_OTP_LENGTH && /^\d+$/.test(otpJoined);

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
      setOtp(Array(PHONE_OTP_LENGTH).fill(""));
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
        setOtp(Array(PHONE_OTP_LENGTH).fill(""));
        setPending(false);
        return;
      }
      // Signed in — keep the cart and continue (or wherever ?next= says).
      router.push(nextPath);
      router.refresh();
    } catch {
      setError("That code didn't work. Please try again.");
      setPending(false);
    }
  }

  async function handleResend() {
    if (resendCountdown > 0 || pending) return;
    await requestCode();
  }

  function changeNumber() {
    setStep("phone");
    setOtp(Array(PHONE_OTP_LENGTH).fill(""));
    setError(null);
    setResendCountdown(0);
  }

  return (
    <main className="paper-grain min-h-screen bg-cream px-5 py-14 md:px-6 md:py-20">
      <div className="mx-auto flex max-w-md flex-col items-center">
        <Link href="/" aria-label="Aarna home" className="flex items-center">
          <Image
            src="/brand/aarna-header-logo-transparent.png"
            alt="Aarna"
            width={180}
            height={180}
            priority
            className="logo-blend h-14 w-14 object-contain"
          />
        </Link>

        <h1 className="mt-7 font-display text-[40px] uppercase leading-[1.06] tracking-[0.02em] text-maroon md:text-5xl">
          {step === "phone" ? "SIGN IN" : "ENTER YOUR CODE"}
        </h1>
        <p className="mt-3 max-w-xs break-words text-center text-sm leading-6 text-charcoal/60">
          {step === "phone"
            ? "Use the mobile number linked to your Aarna account — we'll text you a one-time code."
            : `We sent a ${PHONE_OTP_LENGTH}-digit code to ${maskedPhone}.`}
        </p>

        {step === "phone" ? (
          <form onSubmit={handleSend} className="mt-9 w-full space-y-4" noValidate>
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
        ) : (
          <form onSubmit={handleVerify} className="mt-9 w-full space-y-5" noValidate>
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
        )}

        <p className="mt-8 text-center text-xs text-charcoal/55">
          <Link
            href={`/login?next=${encodeURIComponent(nextPath)}`}
            className="soft-link text-cocoa"
          >
            Sign in with email or Google instead
          </Link>
        </p>

        <div className="mt-8 flex items-center gap-2 text-xs text-charcoal/45">
          <ShieldCheck className="h-3.5 w-3.5 text-cocoa" aria-hidden="true" />
          Secure sign-in · we never store your code
        </div>
      </div>
    </main>
  );
}
