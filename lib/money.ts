/**
 * Turns what an admin typed into a rupee box into paise. The one parser for
 * every rupee input, so "1,999" can't mean ₹1 on one screen and ₹1,999 on
 * another.
 *
 * Accepts a plain amount only: 1999, 1999.5, 1,999.50, 1,00,000 and an
 * optional ₹ or Rs in front. Anything else is null (never a guess), so the
 * form can ask again instead of saving a wrong price.
 */
const PLAIN = /^\d+(\.\d{1,2})?$/;
// Indian (1,00,000) and western (100,000) grouping. The last group is always
// three digits, so a slip like "1,99" is refused.
const GROUPED = /^\d{1,3}(,\d{2,3})*,\d{3}(\.\d{1,2})?$/;
// The database keeps amounts as 32-bit whole numbers.
const MAX_PAISE = 2_147_483_647;

/** Shown under a rupee box when the text can't be read as an amount. */
export const RUPEE_INPUT_ERROR = "Enter a plain amount, like 1999 or 1,999.50";

export function parseRupeesToPaise(text: string): number | null {
  const amount = text.trim().replace(/^(₹|rs\.?)\s*/i, "");
  if (!PLAIN.test(amount) && !GROUPED.test(amount)) return null;
  const paise = Math.round(Number(amount.replace(/,/g, "")) * 100);
  return paise <= MAX_PAISE ? paise : null;
}

/** Paise as the plain text a rupee box starts with: 199950 → "1999.5". */
export function paiseToRupeesInput(paise: number): string {
  return (paise / 100).toString();
}
