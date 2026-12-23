"use server";

import { cookies } from "next/headers";
import { getCurrentCustomer } from "@/lib/actions/auth";
import {
  MOBILE_PROMPT_COOKIE,
  MOBILE_PROMPT_SNOOZE_SECONDS,
} from "@/lib/auth/mobile-prompt";

/**
 * "Not now" on the add-your-mobile-number nudge: remember it for a couple of
 * weeks, for this customer only. A cookie, not a database column — it is a
 * nicety, so it needs no schema and nothing to clean up.
 */
export async function snoozeMobilePrompt(): Promise<{ ok: boolean }> {
  const customer = await getCurrentCustomer();
  if (!customer) return { ok: false };

  const jar = await cookies();
  jar.set(MOBILE_PROMPT_COOKIE, customer.id, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/account",
    maxAge: MOBILE_PROMPT_SNOOZE_SECONDS,
  });
  return { ok: true };
}
