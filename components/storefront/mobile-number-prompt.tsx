"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { snoozeMobilePrompt } from "@/lib/actions/mobile-prompt";

const buttonClass =
  "inline-flex items-center gap-2 whitespace-nowrap rounded-full bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cream transition duration-500 hover:bg-cocoa/90";
const quietButtonClass =
  "whitespace-nowrap text-[11px] font-medium uppercase tracking-[0.18em] text-cocoa transition duration-500 hover:text-cocoa/70 disabled:opacity-50";

/**
 * A gentle nudge at the top of the account pages for someone who has no
 * verified mobile number (email / Google sign-ups): add one and sign in with a
 * one-time text code next time. It links to the "mobile sign-in" card on the
 * profile page, where the real add-a-number flow lives — this never duplicates
 * it. "Not now" hides it at once and remembers that for a while (the server
 * action sets a cookie; if that fails the card simply reappears next visit).
 */
export function MobileNumberPrompt() {
  const [hidden, setHidden] = useState(false);
  const [pending, startTransition] = useTransition();

  if (hidden) return null;

  function handleNotNow() {
    setHidden(true);
    startTransition(async () => {
      try {
        await snoozeMobilePrompt();
      } catch {
        /* the card just comes back on the next visit */
      }
    });
  }

  return (
    <section
      aria-labelledby="mobile-prompt-heading"
      className="mb-8 rounded-2xl border border-cocoa/12 bg-cream/70 p-5"
    >
      <p
        id="mobile-prompt-heading"
        className="text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55"
      >
        add your mobile number
      </p>
      <p className="mt-1.5 text-sm leading-6 text-charcoal/72">
        Sign in with a one-time code texted to your phone, instead of your email or Google. It takes about a
        minute.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-3">
        <Link href="/account/profile#mobile-signin" className={buttonClass}>
          Add mobile number
        </Link>
        <button type="button" onClick={handleNotNow} disabled={pending} className={quietButtonClass}>
          Not now
        </button>
      </div>
    </section>
  );
}
