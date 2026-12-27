import type { PostalLookup } from "./india-postal";

/**
 * What checkout knows about the pincode in the address. Where Delhivery doesn't
 * deliver, or doesn't collect cash, the order is still taken, Cash on Delivery
 * too, and the shop sends it another way (client decision, Dec 27, 2026). The
 * customer isn't told; the admin order page is where it's said.
 */
export interface PincodeStatus {
  checking: boolean;
  /** India Post has no such pincode. The only answer that stops an order. */
  notFound: boolean;
  /** India Post knows it, or Delhivery delivers there. */
  verified: boolean;
  postalHint: string | null;
  etaDays?: string;
}

export const CHECKING_PINCODE: PincodeStatus = {
  checking: true,
  notFound: false,
  verified: false,
  postalHint: null,
};

export function pincodeStatus(
  postal: PostalLookup,
  delhivery: { serviceable: boolean; etaDays?: string },
): PincodeStatus {
  if (postal.status === "not_found") {
    return { ...CHECKING_PINCODE, checking: false, notFound: true };
  }
  return {
    checking: false,
    notFound: false,
    verified: postal.status === "found" || delhivery.serviceable,
    postalHint:
      postal.status === "found" ? `${postal.record.district}, ${postal.record.state}` : null,
    etaDays: delhivery.serviceable ? delhivery.etaDays : undefined,
  };
}

export function pincodeMessage(status: PincodeStatus): string {
  if (status.checking) return "Verifying address…";
  if (status.notFound) return "This pincode isn't in the postal database";
  if (!status.verified) return "We couldn't check this pincode, so please make sure it's right";
  return [
    "✓ Verified",
    status.postalHint,
    // The number of days is Delhivery's, so not promised where it won't deliver.
    status.etaDays ? `Delivery in ${status.etaDays} days` : "Deliverable",
  ]
    .filter(Boolean)
    .join(" · ");
}
