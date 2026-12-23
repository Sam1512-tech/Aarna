import { RUPEE_INPUT_ERROR, parseRupeesToPaise } from "@/lib/money";

export const PERCENT_ERROR =
  "Use a whole number from 1 to 100. Half percents like 12.5 aren't supported.";

/**
 * Reads the discount box on the coupon forms: a whole percent, or rupees as
 * paise. 12.5% is refused, not rounded: rounding gave customers 13%.
 */
export function parseCouponValue(
  type: "flat" | "percent",
  text: string,
): { value: number; error?: undefined } | { value: null; error?: string } {
  if (!text.trim()) return { value: null };
  if (type === "percent") {
    const value = /^\d+$/.test(text.trim()) ? Number(text) : 0;
    return value >= 1 && value <= 100 ? { value } : { value: null, error: PERCENT_ERROR };
  }
  const paise = parseRupeesToPaise(text);
  if (paise === null) return { value: null, error: RUPEE_INPUT_ERROR };
  return paise > 0 ? { value: paise } : { value: null, error: "Must be more than ₹0" };
}
