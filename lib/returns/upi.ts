import { UPI_ID_MAX } from "./limits";

// name@bank — the bank part never has a dot, which is what tells a UPI ID apart
// from an email address (name@gmail.com).
const NAME_AT_BANK = /^[a-z0-9][a-z0-9._-]*@[a-z][a-z0-9]+$/i;
// A bank account written as a UPI ID: account number @ IFSC .ifsc.npci
const ACCOUNT_AT_IFSC = /^\d{9,18}@[a-z]{4}0[a-z0-9]{6}\.ifsc\.npci$/i;

/**
 * What's wrong with a UPI ID someone typed for their refund, or null when it's
 * fine. Blank is fine: it's optional, the admin can ask for it later.
 *
 * Shape only. It can't tell whether the ID exists or whose it is.
 */
export function upiIdProblem(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (
    value.length <= UPI_ID_MAX &&
    (NAME_AT_BANK.test(value) || ACCOUNT_AT_IFSC.test(value))
  ) {
    return null;
  }
  return "That doesn't look like a UPI ID. It should be like name@okhdfcbank, not an email address or phone number.";
}
