"use client";

import { Check } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { OtpInput } from "@/components/storefront/login-otp-view";
import {
  removeLinkedPhone,
  sendPhoneLinkOtp,
  verifyPhoneLinkOtp,
} from "@/lib/actions/phone-link";
import { snoozeMobilePrompt } from "@/lib/actions/mobile-prompt";
import { PHONE_OTP_LENGTH, normalizeIndianMobile } from "@/lib/auth/phone-format";

type Mode = "view" | "phone" | "otp";

const RESEND_SECONDS = 30;

interface AccountMobileSigninProps {
  /** e.g. "+91 ••••••3210" when a number is already verified, else null. */
  linkedMasked: string | null;
}

/**
 * Lets a signed-in customer add (and prove) a mobile number so they can sign in
 * with it next time — the way a visitor who has never ordered gets mobile
 * sign-in. Rendered only when mobile sign-in is switched on (the page decides).
 */
export function AccountMobileSignin({ linkedMasked }: AccountMobileSigninProps) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("view");
  const [phone, setPhone] = useState("");
  const [maskedPhone, setMaskedPhone] = useState("");
  const [otp, setOtp] = useState<string[]>(Array(PHONE_OTP_LENGTH).fill(""));
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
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
    const digits = value
      .replace(/\D/g, "")
      .replace(/^(91|0)(?=\d{10}$)/, "")
      .slice(0, 10);
    setPhone(digits);
  }

  function reset() {
    setMode("view");
    setPhone("");
    setOtp(Array(PHONE_OTP_LENGTH).fill(""));
    setError(null);
    setResendCountdown(0);
    setConfirmRemove(false);
  }

  async function requestCode(): Promise<boolean> {
    setError(null);
    setPending(true);
    try {
      const result = await sendPhoneLinkOtp(phone);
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
    setDone(null);
    if (await requestCode()) {
      setOtp(Array(PHONE_OTP_LENGTH).fill(""));
      setMode("otp");
    }
  }

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    if (!otpIsValid || pending) return;
    setError(null);
    setPending(true);
    try {
      const result = await verifyPhoneLinkOtp({ phone, code: otpJoined });
      if (!result.ok) {
        setError(result.message ?? "That code didn't work. Please try again.");
        setOtp(Array(PHONE_OTP_LENGTH).fill(""));
        return;
      }
      reset();
      setDone("Done — you can now sign in with this number.");
      router.refresh();
    } catch {
      setError("That code didn't work. Please try again.");
    } finally {
      setPending(false);
    }
  }

  async function handleRemove() {
    setError(null);
    setPending(true);
    try {
      const result = await removeLinkedPhone();
      if (!result.ok) {
        setError(result.message ?? "Couldn't remove the number. Please try again.");
        return;
      }
      // They chose to remove it — don't nudge them to add it back on the next page.
      await snoozeMobilePrompt().catch(() => undefined);
      reset();
      setDone("Mobile sign-in removed.");
      router.refresh();
    } catch {
      setError("Couldn't remove the number. Please try again.");
    } finally {
      setPending(false);
    }
  }

  const buttonClass =
    "inline-flex items-center gap-2 rounded-full bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cream transition duration-500 hover:bg-cocoa/90 disabled:opacity-50";
  const quietButtonClass =
    "text-[11px] font-medium uppercase tracking-[0.18em] text-cocoa transition duration-500 hover:text-cocoa/70 disabled:opacity-50";

  return (
    <section
      id="mobile-signin"
      className="mt-12 max-w-md scroll-mt-36 border-t border-cocoa/15 pt-8"
      aria-labelledby="mobile-signin-heading"
    >
      <p
        id="mobile-signin-heading"
        className="text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55"
      >
        mobile sign-in
      </p>

      {mode === "view" ? (
        <div className="mt-4 space-y-4">
          {linkedMasked ? (
            <p className="text-sm leading-6 text-charcoal/72">
              You can sign in with <span className="font-medium text-charcoal">{linkedMasked}</span> —{" "}
              we&apos;ll text you a one-time code.
            </p>
          ) : (
            <p className="text-sm leading-6 text-charcoal/72">
              Add your mobile number to sign in with a one-time code instead of your email or Google.
            </p>
          )}

          {done ? (
            <p aria-live="polite" className="flex items-center gap-1.5 text-xs text-cocoa">
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              {done}
            </p>
          ) : null}

          {error ? (
            <p role="alert" className="text-xs text-burnt-red">
              {error}
            </p>
          ) : null}

          {confirmRemove ? (
            <div className="flex items-center gap-4">
              <span className="text-sm text-charcoal/72">Remove this number?</span>
              <button type="button" onClick={handleRemove} disabled={pending} className={quietButtonClass}>
                {pending ? "Removing…" : "Yes, remove"}
              </button>
              <button type="button" onClick={() => setConfirmRemove(false)} disabled={pending} className={quietButtonClass}>
                Keep it
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-5">
              <button
                type="button"
                onClick={() => {
                  setDone(null);
                  setError(null);
                  setMode("phone");
                }}
                className={buttonClass}
              >
                {linkedMasked ? "Change number" : "Add mobile number"}
              </button>
              {linkedMasked ? (
                <button type="button" onClick={() => setConfirmRemove(true)} className={quietButtonClass}>
                  Remove
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {mode === "phone" ? (
        <form onSubmit={handleSend} className="mt-4 space-y-4" noValidate>
          <label className="block">
            <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
              Mobile number
            </span>
            <div className="mt-1.5 flex items-center gap-3 rounded-xl border border-cocoa/20 bg-cream px-4 py-2.5 transition duration-500 focus-within:border-cocoa">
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

          {error ? (
            <p role="alert" className="text-xs text-burnt-red">
              {error}
            </p>
          ) : null}

          <div className="flex items-center gap-5">
            <button type="submit" disabled={!phoneIsValid || pending} className={buttonClass}>
              {pending ? "Sending code…" : "Send code"}
            </button>
            <button type="button" onClick={reset} disabled={pending} className={quietButtonClass}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {mode === "otp" ? (
        <form onSubmit={handleVerify} className="mt-4 space-y-4" noValidate>
          <p className="text-sm leading-6 text-charcoal/72">
            We sent a {PHONE_OTP_LENGTH}-digit code to {maskedPhone}.
          </p>
          <div>
            <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
              Verification code
            </span>
            <OtpInput
              value={otp}
              onChange={setOtp}
              onComplete={() => {
                // Wait for the last digit to render (the button is disabled until
                // then); a disabled button — a request already in flight — ignores it.
                window.setTimeout(() => {
                  document.getElementById("link-otp-form-submit")?.click();
                }, 0);
              }}
            />
          </div>

          {error ? (
            <p role="alert" className="text-xs text-burnt-red">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-5">
            <button id="link-otp-form-submit" type="submit" disabled={!otpIsValid || pending} className={buttonClass}>
              {pending ? "Verifying…" : "Verify number"}
            </button>
            <button
              type="button"
              onClick={() => {
                if (resendCountdown > 0 || pending) return;
                void requestCode().then((sent) => {
                  if (sent) setOtp(Array(PHONE_OTP_LENGTH).fill(""));
                });
              }}
              disabled={resendCountdown > 0 || pending}
              className={quietButtonClass}
            >
              {resendCountdown > 0 ? `Resend in ${resendCountdown}s` : "Resend code"}
            </button>
            <button type="button" onClick={() => setMode("phone")} disabled={pending} className={quietButtonClass}>
              Change number
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
