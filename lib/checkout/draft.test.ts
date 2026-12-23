import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCheckoutDraft,
  clearCheckoutDraft,
  readCheckoutDraft,
  resolveCheckoutDraft,
  writeCheckoutDraft,
} from "./draft";

const HOME = { id: "home", isDefault: true, fullName: "Asha Rao", phone: "9876543210", line1: "12 New Road", line2: "Near the park", city: "Bengaluru", state: "Karnataka", pincode: "560038" };
const WORK = { ...HOME, id: "work", isDefault: false, line1: "99 Work Road", line2: "" };
const BLANK = { fullName: "", phone: "", line1: "", line2: "", city: "", state: "", pincode: "" };
const OTHER = { email: "old@example.com", gstNumber: "29ABCDE1234F1Z5", whatsappOptIn: false, saveAddress: false };
const TYPED = { ...OTHER, fullName: "Ravi", phone: "9000000001", line1: "5 Typed Street", line2: "", city: "Pune", state: "Maharashtra", pincode: "411001", saveAddress: true };

type Book = Parameters<typeof buildCheckoutDraft>[1];
/** Saved with one address book, reopened with another (the same one unless given). */
function reopen(before: Book, ticked: string | null, values: Record<string, unknown>, after: Book = before) {
  return resolveCheckoutDraft(JSON.stringify(buildCheckoutDraft("asha", before, ticked, values)), "asha", after);
}
const form = (address: Record<string, unknown>) => {
  const { id: _id, isDefault: _d, ...fields } = address;
  return { ...OTHER, ...fields };
};

describe("whose draft it is", () => {
  const raw = JSON.stringify(buildCheckoutDraft("asha", [HOME], null, TYPED));
  it("another customer's draft is never shown", () => {
    expect(resolveCheckoutDraft(raw, "someone-else", [HOME])).toBeNull();
  });
  it("a draft from the old version (no owner) is never shown", () => {
    expect(resolveCheckoutDraft(JSON.stringify(TYPED), "asha", [HOME])).toBeNull();
  });
  it("never restores the email — it is the signed-in account's", () => {
    expect(resolveCheckoutDraft(raw, "asha", [HOME])?.values).not.toHaveProperty("email");
  });
  it.each([null, "", "{", "null", "[]", JSON.stringify({ customerId: "asha" })])("ignores a missing or broken draft: %s", (r) => {
    expect(resolveCheckoutDraft(r, "asha", [HOME])).toBeNull();
  });
});

describe("a saved address is ticked", () => {
  it("details typed over it for this order come back, with it still ticked", () => {
    const r = reopen([HOME, WORK], "home", form({ ...HOME, line1: "14 New Road", phone: "9000000009" }));
    expect(r?.addressId).toBe("home");
    expect(r?.values).toMatchObject({ line1: "14 New Road", phone: "9000000009", city: "Bengaluru" });
  });

  it("corrected in the address book since → its current details, whole, even over typed changes", () => {
    const old = { ...HOME, line1: "12 Old Road", pincode: "560001" };
    const untouched = reopen([old], "home", form(old), [HOME]);
    const typedOver = reopen([old], "home", form({ ...old, city: "Mysuru" }), [HOME]);
    for (const r of [untouched, typedOver]) {
      expect(r?.addressId).toBe("home");
      expect(r?.values).toMatchObject({ line1: "12 New Road", city: "Bengaluru", pincode: "560038" });
    }
  });

  it("another address picked at checkout stays picked", () => {
    const r = reopen([HOME, WORK], "work", form(WORK));
    expect(r?.addressId).toBe("work");
    expect(r?.values).toMatchObject({ line1: "99 Work Road", line2: "" });
  });

  it("a new default chosen since wins, and the GST number still comes back", () => {
    const after = [{ ...HOME, isDefault: false }, { ...WORK, isDefault: true }];
    const r = reopen([HOME, WORK], "home", form(HOME), after);
    expect(r?.addressId).toBe("work");
    expect(r?.values).toMatchObject({ line1: "99 Work Road", gstNumber: "29ABCDE1234F1Z5" });
  });

  it("deleted since → the page opens as usual, and the GST number still comes back", () => {
    const r = reopen([HOME, WORK], "work", form(WORK), [HOME]);
    expect(r?.addressId).toBe("home");
    expect(r?.values).toMatchObject({ line1: "12 New Road", gstNumber: "29ABCDE1234F1Z5" });
  });

  it("'save this address' is never left on underneath a saved address", () => {
    expect(reopen([HOME], "home", { ...form(HOME), saveAddress: true })?.values.saveAddress).toBe(false);
  });
});

describe("typing a new address", () => {
  it("comes back as a new address, not under a saved one, blanks included", () => {
    const { line2: _l, ...noLine2 } = TYPED;
    const r = reopen([HOME], null, noLine2);
    expect(r?.addressId).toBeNull();
    expect(r?.values).toMatchObject({ line1: "5 Typed Street", line2: "", city: "Pune", saveAddress: true });
  });

  it("only a name typed so far still counts", () => {
    const r = reopen([HOME], null, { ...OTHER, ...BLANK, fullName: "Gift Person" });
    expect(r).toMatchObject({ addressId: null, values: { fullName: "Gift Person", line1: "" } });
  });

  it("an untouched form doesn't hide the saved addresses, but keeps the GST number", () => {
    const r = reopen([HOME], null, { ...OTHER, ...BLANK, line2: " " });
    expect(r).toMatchObject({ addressId: "home", values: { line1: "12 New Road", gstNumber: "29ABCDE1234F1Z5" } });
  });

  it("the account's own prefilled name doesn't hide a first address saved since", () => {
    expect(reopen([], null, { ...OTHER, ...BLANK, fullName: "Asha Rao" }, [HOME])?.addressId).toBe("home");
  });

  it("no saved addresses: what was typed comes back and blanks leave the account's own details alone", () => {
    const r = reopen([], null, { ...OTHER, ...BLANK, fullName: "Asha R" });
    expect(r?.values).toMatchObject({ fullName: "Asha R", gstNumber: "29ABCDE1234F1Z5", whatsappOptIn: false });
    expect(r?.values).not.toHaveProperty("phone");
  });
});

describe("the WhatsApp box", () => {
  it("can come back unticked, but a draft never ticks it — the profile may have been switched off since", () => {
    expect(reopen([HOME], "home", { ...form(HOME), whatsappOptIn: true })?.values).not.toHaveProperty("whatsappOptIn");
    expect(reopen([HOME], "home", { ...form(HOME), whatsappOptIn: false })?.values.whatsappOptIn).toBe(false);
  });
});

describe("storage", () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("what is written comes back for the same customer", () => {
    writeCheckoutDraft("asha", [], null, TYPED);
    expect(readCheckoutDraft("asha", [])?.values.line1).toBe("5 Typed Street");
  });

  it("the next customer on this browser sees nothing, and the first one's details are wiped", () => {
    writeCheckoutDraft("asha", [], null, TYPED);
    expect(readCheckoutDraft("ravi", [])).toBeNull();
    expect(store.size).toBe(0);
  });

  it("an address book that failed to load doesn't cost the customer their draft", () => {
    writeCheckoutDraft("asha", [HOME], "home", form({ ...HOME, line1: "14 New Road" }));
    readCheckoutDraft("asha", []);
    expect(readCheckoutDraft("asha", [HOME])?.values.line1).toBe("14 New Road");
  });

  it("clear removes it", () => {
    writeCheckoutDraft("asha", [], null, TYPED);
    clearCheckoutDraft();
    expect(store.size).toBe(0);
  });
});
