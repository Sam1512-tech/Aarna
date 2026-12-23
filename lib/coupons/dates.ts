import { istDay, istDayEnd, istDayStart } from "@/lib/ist";

/**
 * When a coupon really starts and ends. "Starts on" means 00:00 IST that day;
 * "expires on" means the end of that day in IST. The checkout, the admin forms
 * and the coupon list all read a stored date through these two functions.
 *
 * Coupons saved before this rule hold exactly 00:00:00.000 UTC of the chosen
 * day (what `new Date("2026-12-31")` gives), which is 05:30 IST: such a coupon
 * died at 5:30 in the morning of its own last day. New dates are never saved
 * at that instant, so it can only mean "this day, no time". Those rows get the
 * same full-day meaning without changing the data.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

function isDayOnly(at: Date): boolean {
  return at.getTime() % DAY_MS === 0;
}

type StoredDate = Date | string | null | undefined;

/** The first moment the coupon can be used, or null when it has no start. */
export function couponStart(stored: StoredDate): Date | null {
  if (!stored) return null;
  const at = new Date(stored);
  return isDayOnly(at) ? istDayStart(istDay(at)) : at;
}

/** The last moment the coupon can be used, or null when it never expires. */
export function couponEnd(stored: StoredDate): Date | null {
  if (!stored) return null;
  const at = new Date(stored);
  return isDayOnly(at) ? istDayEnd(istDay(at)) : at;
}
