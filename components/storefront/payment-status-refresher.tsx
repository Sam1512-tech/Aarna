"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

// Payments are normally confirmed within seconds, so look often at first, then
// ease off, and stop after about three minutes.
const FAST_MS = 3000;
const FAST_TRIES = 10;
const SLOW_MS = 10000;
const MAX_TRIES = 25;

/**
 * Keeps a "we're confirming your payment" page up to date by itself: re-reads
 * the page until the server stops rendering this component.
 */
export function PaymentStatusRefresher() {
  const router = useRouter();

  useEffect(() => {
    let tries = 0;
    let timer: number;
    function schedule() {
      timer = window.setTimeout(
        () => {
          tries += 1;
          // Nobody is looking at a hidden tab, so don't use up the tries on it.
          if (document.visibilityState === "hidden") tries -= 1;
          else router.refresh();
          if (tries < MAX_TRIES) schedule();
        },
        tries < FAST_TRIES ? FAST_MS : SLOW_MS,
      );
    }
    schedule();
    return () => window.clearTimeout(timer);
  }, [router]);

  return null;
}
