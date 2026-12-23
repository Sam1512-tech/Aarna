/**
 * The half-filled checkout form, kept in this browser so a reload (or a trip to
 * the bag and back) doesn't lose what was typed.
 *
 * Rules, each learned from getting it wrong:
 *
 *  1. A draft belongs to ONE customer. It used to be a single unowned entry, so
 *     the next person to sign in on a shared phone or computer was shown the
 *     previous one's name, number and address (and GST number). It now carries
 *     its owner's id, is thrown away for anyone else, and is cleared on sign-out.
 *
 *  2. The address ticked and the address in the form must be the same one. The
 *     draft used to be poured over the form whichever saved address was ticked,
 *     so the page could show "Home" selected above some other address, and the
 *     order went to what was in the form.
 *
 *  3. Changes the customer typed over a saved address ("for this order only")
 *     come back — but not on top of an address that has been corrected in the
 *     address book since: then the current details win, all of them, so two
 *     versions are never mixed.
 */
const CHECKOUT_DRAFT_KEY = "aarna-checkout-draft";

const STREET_FIELDS = ["line1", "line2", "city", "state", "pincode"] as const;
const ADDRESS_FIELDS = ["fullName", "phone", ...STREET_FIELDS] as const;
type AddressField = (typeof ADDRESS_FIELDS)[number];
type SavedAddress = { id: string; isDefault?: boolean } & Partial<Record<AddressField, string>>;
type AddressValues = Record<AddressField, string>;

interface StoredDraft {
  customerId: string;
  /** The saved address that was ticked; null = "typing a new address". */
  addressId: string | null;
  /** That address as it was then, so later corrections and typed changes can be told apart. */
  picked: AddressValues | null;
  /** Which saved address the page opened with then (their default), if any. */
  openedWith: string | null;
  values: Record<string, unknown>;
}

export interface RestoredDraft {
  /** The saved address to tick, or null for "typing a new address". */
  addressId: string | null;
  /** Form fields to set. Never includes the email: that's the signed-in account's. */
  values: Record<string, unknown>;
}

/** The saved address checkout opens with: the default, else the first. */
export function openingAddress<T extends SavedAddress>(addresses: readonly T[]): T | null {
  return addresses.find((a) => a.isDefault) ?? addresses[0] ?? null;
}

function addressValues(source: Partial<Record<AddressField, unknown>>): AddressValues {
  return Object.fromEntries(
    ADDRESS_FIELDS.map((f) => [f, typeof source[f] === "string" ? source[f] : ""]),
  ) as AddressValues;
}
const sameAddress = (a: AddressValues, b: AddressValues) => ADDRESS_FIELDS.every((f) => a[f] === b[f]);
const filled = (v: string) => v.trim() !== "";

/** What to store for the form as it stands. */
export function buildCheckoutDraft(
  customerId: string,
  addresses: readonly SavedAddress[],
  addressId: string | null,
  values: Record<string, unknown>,
): StoredDraft {
  const ticked = addresses.find((a) => a.id === addressId);
  return {
    customerId,
    addressId,
    picked: ticked ? addressValues(ticked) : null,
    openedWith: openingAddress(addresses)?.id ?? null,
    values,
  };
}

/** Decides what, if anything, a stored draft puts back into the form. */
export function resolveCheckoutDraft(
  raw: string | null,
  customerId: string,
  addresses: readonly SavedAddress[],
): RestoredDraft | null {
  const draft = parseOwnDraft(raw, customerId);
  if (!draft) return null;

  const opening = openingAddress(addresses);
  const sameDefault = draft.openedWith === (opening?.id ?? null);
  const typed = addressValues(draft.values);

  // Everything that isn't the address (GST number…) always comes back.
  const values: Record<string, unknown> = { ...draft.values };
  delete values.email;
  for (const field of ADDRESS_FIELDS) delete values[field];
  // Ordering saves the WhatsApp box to the customer's profile, so an old draft must
  // never tick it again for someone who has switched it off there since. An
  // unticked box does come back: losing a "no" on reload would be the worse error.
  if (values.whatsappOptIn !== false) delete values.whatsappOptIn;

  const withSaved = (saved: SavedAddress, details: AddressValues): RestoredDraft => ({
    addressId: saved.id,
    // "Save this address" only exists while typing a new one.
    values: { ...values, ...details, saveAddress: false },
  });
  const asOpened = (): RestoredDraft =>
    opening ? withSaved(opening, addressValues(opening)) : { addressId: null, values };

  if (draft.addressId !== null) {
    const saved = addresses.find((a) => a.id === draft.addressId);
    // Deleted since (or the address book couldn't be loaded this time).
    if (!saved) return asOpened();
    const current = addressValues(saved);
    const correctedSince = !draft.picked || !sameAddress(draft.picked, current);
    if (!correctedSince && !sameAddress(typed, current)) return withSaved(saved, typed);
    // Nothing typed over it: if they've chosen a new default since, that's the
    // more recent choice.
    return sameDefault ? withSaved(saved, current) : asOpened();
  }

  // Typing a new address. Having saved ones, only hide them if something was
  // really typed (a name alone may just be the account's own, filled in for them).
  const started =
    STREET_FIELDS.some((f) => filled(typed[f])) ||
    (sameDefault && (filled(typed.fullName) || filled(typed.phone)));
  if (opening) return started ? { addressId: null, values: { ...values, ...typed } } : asOpened();

  // No saved addresses: leave blanks alone, so the account's own name and number
  // stay filled in.
  for (const field of ADDRESS_FIELDS) if (filled(typed[field])) values[field] = typed[field];
  return { addressId: null, values };
}

/** The stored draft if it can be read AND belongs to this customer. */
function parseOwnDraft(raw: string | null, customerId: string): StoredDraft | null {
  if (!raw) return null;
  try {
    const draft = JSON.parse(raw) as Partial<StoredDraft> | null;
    // No owner = saved by the old version, for whoever was signed in then.
    if (!draft || draft.customerId !== customerId) return null;
    if (typeof draft.values !== "object" || draft.values === null) return null;
    return {
      customerId,
      addressId: typeof draft.addressId === "string" ? draft.addressId : null,
      picked: draft.picked ? addressValues(draft.picked) : null,
      openedWith: draft.openedWith ?? null,
      values: draft.values,
    };
  } catch {
    return null;
  }
}

/** Reads this customer's draft; one that is broken or someone else's is wiped. */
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
  addresses: readonly SavedAddress[],
  addressId: string | null,
  values: Record<string, unknown>,
): void {
  try {
    window.localStorage.setItem(
      CHECKOUT_DRAFT_KEY,
      JSON.stringify(buildCheckoutDraft(customerId, addresses, addressId, values)),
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
