import { cookies } from "next/headers";
import { isPhoneLoginEnabled } from "@/lib/auth/phone";
import {
  MOBILE_PROMPT_COOKIE,
  isMobilePromptDue,
  isMobilePromptSnoozed,
} from "@/lib/auth/mobile-prompt";
import { getVerifiedPhone, isAdminAccount } from "@/lib/db/queries/phone-login";
import { safeDbRead } from "@/lib/db/safe-query";

/** The account pages wait at most this long for the answer — then they simply show without the nudge. (A nicety must not slow a page: the lookups normally take milliseconds.) */
const LOOKUP_TIMEOUT_MS = 1500;

/**
 * Should the account pages show the "add your mobile number" nudge to this
 * customer? Cheapest checks first (the feature switch, the "Not now" cookie —
 * neither touches the database); only then the two lookups.
 *
 * It can never break or stall a page: any failure or slow database answers
 * "no nudge", never an error.
 */
export async function shouldShowMobilePrompt(customer: { id: string; email: string }): Promise<boolean> {
  if (!isPhoneLoginEnabled()) return false;

  const jar = await cookies();
  if (isMobilePromptSnoozed(jar.get(MOBILE_PROMPT_COOKIE)?.value, customer.id)) return false;

  const facts = await safeDbRead(
    Promise.all([isAdminAccount(customer.id, customer.email), getVerifiedPhone(customer.id)]),
    { timeoutMs: LOOKUP_TIMEOUT_MS, fallback: null, label: "mobile-prompt" },
  );
  if (!facts) return false;

  const [isAdmin, verifiedPhone] = facts;
  return isMobilePromptDue({ isAdmin, hasVerifiedPhone: verifiedPhone !== null });
}
