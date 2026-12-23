/**
 * The half-filled checkout form, kept in this browser so a reload doesn't lose
 * what was typed.
 *
 * Two rules, both learned from getting them wrong:
 *
 *  1. A draft belongs to ONE customer. It used to be a single unowned entry, so
 *     the next person to sign in on a shared phone or computer was shown the
 *     previous one's name, number and address (and GST number). It now carries
 *     its owner's id, is thrown away for anyone else, and is cleared on sign-out.
 *
 *  2. A saved address always shows its CURRENT details. The draft used to be
 *     poured over the form whichever saved address was ticked, so the page could
 *     show "Home" selected above some other address — or bring back the old
 *     details of an address the customer had just corrected — and the order went
 *     to what was in the form. Address fields come from the draft only when the
 *     customer was typing a new address, and then all of them do, so two
 *     addresses can't be mixed.
 */
const CHECKOUT_DRAFT_KEY = "aarna-checkout-draft";

const ADDRESS_FIELDS = ["fullName", "phone", "line1", "line2", "city", "state", "pincode"] as const;
type AddressField = (typeof ADDRESS_FIELDS)[number];
type SavedAddress = { id: string } & Partial<Record<AddressField, string>>;

export interface RestoredDraft {
  /** The saved address to tick, or null for "typing a new address". */
  addressId: string | null;
  /** Form fields to set. Never includes the email: that's the signed-in account's. */
  values: Record<string, unknown>;
}

/** Decides what, if anything, a stored draft puts back into the form. */
export function resolveCheckoutDraft(
  raw: string | null,
  customerId: string,
  addresses: readonly SavedAddress[],
): RestoredDraft | null {
  if (!raw) return null;
  let draft: { customerId?: unknown; addressId?: unknown; values?: unknown };
  try {
    draft = JSON.parse(raw);
  } catch {
    return null;
  }
  // No owner = saved by the old version, for whoever was signed in then.
  if (!draft || draft.customerId !== customerId) return null;
  if (typeof draft.values !== "object" || draft.values === null) return null;

  const values: Record<string, unknown> = { ...draft.values };
  delete values.email;

  if (typeof draft.addressId === "string") {
    const saved = addresses.find((a) => a.id === draft.addressId);
    // Deleted since: nothing to go back to, so let the page open as usual.
    if (!saved) return null;
    for (const field of ADDRESS_FIELDS) values[field] = saved[field] ?? "";
    return { addressId: saved.id, values };
  }

  // A new address nobody had started typing isn't worth hiding their saved ones for.
  const started = (["line1", "line2", "city", "state", "pincode"] as const).some(
    (f) => typeof values[f] === "string" && (values[f] as string).trim() !== "",
  );
  if (!started) return null;
  for (const field of ADDRESS_FIELDS) {
    if (typeof values[field] !== "string") values[field] = "";
  }
  return { addressId: null, values };
}

/** Reads this customer's draft, discarding one that can't be used. */
export function readCheckoutDraft(
  customerId: string,
  addresses: readonly SavedAddress[],
): RestoredDraft | null {
  try {
    const raw = window.localStorage.getItem(CHECKOUT_DRAFT_KEY);
    const restored = resolveCheckoutDraft(raw, customerId, addresses);
    if (raw && !restored) window.localStorage.removeItem(CHECKOUT_DRAFT_KEY);
    return restored;
  } catch {
    return null; // private mode
  }
}

export function writeCheckoutDraft(
  customerId: string,
  addressId: string | null,
  values: Record<string, unknown>,
): void {
  try {
    window.localStorage.setItem(
      CHECKOUT_DRAFT_KEY,
      JSON.stringify({ customerId, addressId, values }),
    );
  } catch {
    // private mode or quota — the draft just isn't kept
  }
}

export function clearCheckoutDraft(): void {
  try {
    window.localStorage.removeItem(CHECKOUT_DRAFT_KEY);
  } catch {
    // ignore
  }
}
