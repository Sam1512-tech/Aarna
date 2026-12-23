/**
 * "Is this the same address the customer already has?" — used so saving an
 * address at checkout never adds a second copy of one that's already in the book
 * (a retry after a cancelled payment, a double tap, the same address typed again
 * with different spacing or capitals).
 *
 * Plain module, safe for the browser and the server. The comparison ignores case,
 * runs of whitespace and punctuation around the edges, and the way a phone number
 * is typed (+91 / spaces / dashes), but nothing else: a different house number or
 * pincode is a different address.
 */
import { normalizeIndianMobile } from "@/lib/auth/phone-format";

export interface MatchableAddress {
  fullName: string;
  phone: string;
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  pincode: string;
}

function text(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function phoneKey(value: string): string {
  // A number that isn't a valid Indian mobile is compared by its digits only, so
  // two spellings of the same odd number still match.
  return normalizeIndianMobile(value) ?? value.replace(/\D/g, "");
}

export function isSameAddress(a: MatchableAddress, b: MatchableAddress): boolean {
  return (
    text(a.fullName) === text(b.fullName) &&
    phoneKey(a.phone) === phoneKey(b.phone) &&
    text(a.line1) === text(b.line1) &&
    text(a.line2) === text(b.line2) &&
    text(a.city) === text(b.city) &&
    text(a.state) === text(b.state) &&
    a.pincode.replace(/\D/g, "") === b.pincode.replace(/\D/g, "")
  );
}

/** The first of `existing` that is the same address as `candidate`, or null. */
export function findSameAddress<T extends MatchableAddress>(
  existing: readonly T[],
  candidate: MatchableAddress,
): T | null {
  return existing.find((row) => isSameAddress(row, candidate)) ?? null;
}
