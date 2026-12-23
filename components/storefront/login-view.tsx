"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  Eye,
  EyeOff,
  Lock,
  Mail,
  Phone,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useRef, useState, useTransition } from "react";
import {
  login,
  resendSignupConfirmation,
  sendEmailOtp,
} from "@/lib/actions/auth";
import { GoogleSignInButton } from "@/components/storefront/google-signin-button";
import { PhoneSignIn } from "@/components/storefront/phone-sign-in";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;

interface LoginViewProps {
  /** Where to land after successful sign-in. */
  nextPath: string;
  /** Error code forwarded via ?error= from /auth/callback (expired/invalid
   *  recovery or OAuth link, or a missing code) — shown as a friendly notice. */
  initialError?: string;
  /** Offer "Mobile" next to "Email" as the way to sign in. Server-decided
   *  (see isPhoneLoginEnabled) so it only appears when SMS login is fully
   *  configured and switched on — never a tab that leads nowhere. */
  phoneLoginEnabled?: boolean;
  /** Which tab to open first when mobile sign-in is on. */
  initialMethod?: Method;
}

type Mode = "password" | "otp";
export type Method = "mobile" | "email";

const AUTH_CALLBACK_ERRORS: Record<string, string> = {
  missing_code: "That link looks incomplete. Please try again.",
  verification_failed:
    "That link has expired or was already used — please request a new one.",
};

export function LoginView({
  nextPath,
  initialError,
  phoneLoginEnabled = false,
  initialMethod = "mobile",
}: LoginViewProps) {
  const router = useRouter();
  // Without mobile sign-in there is only the email form, exactly as before.
  const [method, setMethod] = useState<Method>(
    phoneLoginEnabled ? initialMethod : "email",
  );
  // Set when the person clicked a tab (not on first paint, and not when they
  // only arrow between tabs) so the first field of that tab takes the cursor.
  const focusPanelRef = useRef(false);
  useEffect(() => {
    if (!focusPanelRef.current) return;
    focusPanelRef.current = false;
    document
      .getElementById(`login-panel-${method}`)
      ?.querySelector<HTMLElement>("input")
      ?.focus();
  }, [method]);
  const [mode, setMode] = useState<Mode>("password");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(
    initialError ? (AUTH_CALLBACK_ERRORS[initialError] ?? null) : null,
  );
  // Set when login fails specifically because the email was never confirmed —
  // unlocks the "resend verification email" action so the user isn't stuck
  // hunting for a lost/expired first email.
  const [showResend, setShowResend] = useState(false);
  const [resendNotice, setResendNotice] = useState<string | null>(null);
  // Set on a generic invalid-credentials failure — a genuinely new person who
  // lands on the password form gets nudged toward signup. Deliberately shown
  // for BOTH wrong-password and no-account (we can't tell them apart, by
  // design — see login() anti-enumeration), so it leaks nothing about whether
  // the email is registered. Not shown for email_not_confirmed (that account
  // exists — the resend action is the right affordance there).
  const [showSignupNudge, setShowSignupNudge] = useState(false);
  // Only used with the tabs: a failed Google start shows right under the Google
  // button whichever tab is open. (Without the tabs it goes into `error`, as it
  // always has.) Keeping it apart also means a late email-form result can never
  // surface on the Mobile tab.
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const emailIsValid = EMAIL_REGEX.test(email);
  const passwordIsValid = password.length >= MIN_PASSWORD;
  const canSubmitPassword = emailIsValid && passwordIsValid && !pending;
  const canSubmitOtp = emailIsValid && !pending;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setGoogleError(null);
    setShowResend(false);
    setResendNotice(null);
    setShowSignupNudge(false);

    if (mode === "password") {
      if (!canSubmitPassword) return;
      startTransition(async () => {
        try {
          const result = await login({ email, password });
          if (!result.ok) {
            setError(result.message ?? "Couldn't sign in. Please try again.");
            if (result.code === "email_not_confirmed") {
              setShowResend(true);
            } else {
              // Generic failure — could be a wrong password or no account at
              // all. Nudge toward signup either way (safe: reveals nothing).
              setShowSignupNudge(true);
            }
            return;
          }
          router.push(nextPath);
        } catch {
          setError("Couldn't sign in. Please try again.");
        }
      });
      return;
    }

    // OTP mode — send the code and hand off to /login/otp.
    if (!canSubmitOtp) return;
    startTransition(async () => {
      try {
        const result = await sendEmailOtp(email);
        if (!result.ok) {
          setError(result.message ?? "Couldn't send code. Please try again.");
          return;
        }
        // Take them to the OTP verification page prefilled with the email.
        router.push(
          `/login/otp?next=${encodeURIComponent(nextPath)}&email=${encodeURIComponent(email)}`,
        );
      } catch {
        setError("Couldn't send code. Please try again.");
      }
    });
  }

  const emailSignIn = (
    <>
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <label className="block">
          <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
            Email address
          </span>
          <div className="mt-2 flex items-center gap-3 rounded-xl border border-cocoa/20 bg-cream px-4 py-3 transition duration-500 focus-within:border-cocoa">
            <Mail
              className="h-4 w-4 shrink-0 text-cocoa"
              aria-hidden="true"
            />
            <input
              type="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full bg-transparent text-base text-charcoal outline-none placeholder:text-charcoal/35"
              aria-label="Email address"
              autoFocus
            />
          </div>
        </label>

        {mode === "password" ? (
          <>
            <label className="block">
              <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
                Password
              </span>
              <div className="mt-2 flex items-center gap-3 rounded-xl border border-cocoa/20 bg-cream px-4 py-3 transition duration-500 focus-within:border-cocoa">
                <Lock
                  className="h-4 w-4 shrink-0 text-cocoa"
                  aria-hidden="true"
                />
                <input
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full bg-transparent text-base text-charcoal outline-none placeholder:text-charcoal/35"
                  aria-label="Password"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((s) => !s)}
                  aria-label={
                    showPassword ? "Hide password" : "Show password"
                  }
                  aria-pressed={showPassword}
                  className="inline-flex h-10 w-10 items-center justify-center rounded-full text-cocoa/60 transition duration-500 hover:bg-cocoa/10 hover:text-cocoa"
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </label>

            <div className="flex justify-end">
              <Link
                href="/forgot-password"
                className="soft-link text-xs text-cocoa"
              >
                Forgot password?
              </Link>
            </div>
          </>
        ) : null}

        <SubmitButton
          disabled={
            mode === "password" ? !canSubmitPassword : !canSubmitOtp
          }
          label={
            pending
              ? mode === "password"
                ? "Signing in…"
                : "Sending code…"
              : mode === "password"
                ? "Sign in"
                : "Send one-time code"
          }
        />

        {error ? (
          <p className="text-center text-xs text-burnt-red">
            {error}
          </p>
        ) : null}

        {showSignupNudge ? (
          <p className="text-center text-xs text-charcoal/60">
            New to Aarna?{" "}
            <Link
              href={`/signup?next=${encodeURIComponent(nextPath)}`}
              className="soft-link text-cocoa"
            >
              Create an account
            </Link>
          </p>
        ) : null}

        {resendNotice ? (
          <p className="text-center text-xs text-cocoa">{resendNotice}</p>
        ) : null}

        {showResend && !resendNotice ? (
          <div className="text-center">
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                startTransition(async () => {
                  try {
                    const res = await resendSignupConfirmation(email);
                    if (res.ok) {
                      setShowResend(false);
                      setError(null);
                      setResendNotice(
                        res.message ??
                          "We've sent a fresh verification link.",
                      );
                    } else {
                      setError(
                        res.message ?? "Couldn't resend. Please try again.",
                      );
                    }
                  } catch {
                    setError("Couldn't resend. Please try again.");
                  }
                });
              }}
              className="soft-link text-xs text-cocoa disabled:opacity-50"
            >
              Resend verification email
            </button>
          </div>
        ) : null}
      </form>

      <div className="text-center">
        <button
          type="button"
          onClick={() => {
            setMode(mode === "password" ? "otp" : "password");
            setError(null);
            setShowResend(false);
            setShowSignupNudge(false);
          }}
          className="soft-link text-xs text-charcoal/55 hover:text-cocoa"
        >
          {mode === "password"
            ? "Prefer a one-time code? Sign in without a password"
            : "Prefer a password? Sign in the classic way"}
        </button>
      </div>
    </>
  );

  const google = (
    <GoogleSignInButton
      nextPath={nextPath}
      disabled={pending}
      onError={phoneLoginEnabled ? setGoogleError : setError}
    />
  );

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

        <h1 className="mt-8 font-display text-[38px] uppercase leading-[1.06] tracking-[0.02em] text-maroon md:text-5xl">
          Sign in
        </h1>
        <p className="mt-3 max-w-xs text-center text-sm leading-6 text-charcoal/60">
          Welcome back — sign in the way that suits you.
        </p>

        <div className="mt-10 w-full space-y-6">
          {phoneLoginEnabled ? (
            <>
              <MethodTabs
                method={method}
                onSelect={(m) => {
                  if (m !== method) focusPanelRef.current = true;
                  setMethod(m);
                  // Leave nothing from the other tab behind (a "resend
                  // verification" link or the sign-up nudge with no message).
                  setError(null);
                  setGoogleError(null);
                  setShowResend(false);
                  setResendNotice(null);
                  setShowSignupNudge(false);
                }}
              />

              <div
                role="tabpanel"
                id="login-panel-mobile"
                aria-labelledby="login-tab-mobile"
                hidden={method !== "mobile"}
              >
                <PhoneSignIn nextPath={nextPath} />
              </div>

              <div
                role="tabpanel"
                id="login-panel-email"
                aria-labelledby="login-tab-email"
                hidden={method !== "email"}
                className="space-y-6"
              >
                {emailSignIn}
              </div>

              <Divider label="Or continue with Google" />

              {google}

              {googleError ? (
                <p className="text-center text-xs leading-5 text-burnt-red" role="alert">
                  {googleError}
                </p>
              ) : null}
            </>
          ) : (
            <>
              {google}

              <Divider label="Or continue with email" />

              {emailSignIn}
            </>
          )}
        </div>

        <div className="mt-10 flex items-center gap-2 text-xs text-charcoal/45">
          <ShieldCheck className="h-3.5 w-3.5 text-cocoa" aria-hidden="true" />
          {phoneLoginEnabled && method === "mobile"
            ? "Secure sign-in · we never store your code"
            : "Secure sign-in · we never store your password in plain text"}
        </div>

        <p className="mt-6 text-center text-xs text-charcoal/50">
          New to Aarna?{" "}
          <Link
            href={`/signup?next=${encodeURIComponent(nextPath)}`}
            className="soft-link text-cocoa"
          >
            Create an account
          </Link>
        </p>

        <p className="mt-6 text-center text-xs leading-6 text-charcoal/40">
          By continuing, you agree to our{" "}
          <Link href="/terms" className="soft-link">
            Terms
          </Link>{" "}
          and{" "}
          <Link href="/privacy-policy" className="soft-link">
            Privacy policy
          </Link>
          .
        </p>
      </div>
    </main>
  );
}

function Divider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-4">
      <span className="h-px flex-1 bg-cocoa/15" aria-hidden="true" />
      <span className="text-[10px] font-medium uppercase tracking-[0.24em] text-charcoal/45">
        {label}
      </span>
      <span className="h-px flex-1 bg-cocoa/15" aria-hidden="true" />
    </div>
  );
}

function SubmitButton({
  disabled,
  label,
}: {
  disabled: boolean;
  label: string;
}) {
  return (
    <button
      type="submit"
      disabled={disabled}
      className="group/cta flex min-h-[56px] w-full items-center justify-center rounded-2xl bg-maroon px-6 shadow-[0_18px_40px_rgba(74,31,31,0.22)] transition duration-700 hover:bg-maroon/90 hover:shadow-[0_22px_52px_rgba(74,31,31,0.3)] disabled:opacity-50 disabled:hover:bg-maroon disabled:hover:shadow-[0_18px_40px_rgba(74,31,31,0.22)]"
    >
      <span className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.24em] text-cream">
        {label}
        <ArrowRight
          className="h-4 w-4 transition-transform duration-500 group-hover/cta:translate-x-1"
          aria-hidden="true"
        />
      </span>
    </button>
  );
}

const METHOD_TABS: { id: Method; label: string; Icon: typeof Phone }[] = [
  { id: "mobile", label: "Mobile", Icon: Phone },
  { id: "email", label: "Email", Icon: Mail },
];

/** Choose how to sign in. Same underline-tab look as the account pages' tabs;
 *  arrow keys move between the tabs, Enter / Space picks one. */
function MethodTabs({
  method,
  onSelect,
}: {
  method: Method;
  onSelect: (m: Method) => void;
}) {
  function moveFocus(e: React.KeyboardEvent<HTMLDivElement>) {
    // From whichever tab has focus now (it may not be the selected one yet).
    const focused = METHOD_TABS.findIndex(
      (t) => `login-tab-${t.id}` === document.activeElement?.id,
    );
    const i = focused < 0 ? METHOD_TABS.findIndex((t) => t.id === method) : focused;
    const next =
      e.key === "ArrowRight"
        ? (i + 1) % METHOD_TABS.length
        : e.key === "ArrowLeft"
          ? (i - 1 + METHOD_TABS.length) % METHOD_TABS.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? METHOD_TABS.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    document.getElementById(`login-tab-${METHOD_TABS[next].id}`)?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label="How would you like to sign in?"
      onKeyDown={moveFocus}
      className="grid grid-cols-2 border-b border-cocoa/12"
    >
      {METHOD_TABS.map(({ id, label, Icon }) => {
        const active = method === id;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            id={`login-tab-${id}`}
            aria-selected={active}
            aria-controls={`login-panel-${id}`}
            tabIndex={active ? 0 : -1}
            onClick={() => onSelect(id)}
            className={`relative -mb-px flex items-center justify-center gap-2 px-4 py-3 text-[11px] font-medium uppercase tracking-[0.18em] transition duration-300 ${
              active ? "text-maroon" : "text-charcoal/50 hover:text-charcoal/80"
            }`}
          >
            <Icon className="h-4 w-4" aria-hidden="true" />
            {label}
            {active ? (
              <span
                aria-hidden="true"
                className="absolute inset-x-3 -bottom-px h-0.5 rounded-full bg-maroon"
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
