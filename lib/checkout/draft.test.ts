import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCheckoutDraft, readCheckoutDraft, resolveCheckoutDraft, writeCheckoutDraft } from "./draft";

const HOME = { id: "home", fullName: "Asha Rao", phone: "9876543210", line1: "12 New Road", line2: "Near the park", city: "Bengaluru", state: "Karnataka", pincode: "560038" };
const TYPED = { fullName: "Ravi", phone: "9000000001", line1: "5 Typed Street", line2: "", city: "Pune", state: "Maharashtra", pincode: "411001", email: "old@example.com", gstNumber: "", whatsappOptIn: true, saveAddress: true };
const draft = (over: object) => JSON.stringify({ customerId: "asha", addressId: null, values: TYPED, ...over });

describe("resolveCheckoutDraft", () => {
  it("another customer's draft is never shown", () => {
    expect(resolveCheckoutDraft(draft({}), "someone-else", [HOME])).toBeNull();
  });

  it("a draft from the old version (no owner) is never shown", () => {
    expect(resolveCheckoutDraft(JSON.stringify(TYPED), "asha", [HOME])).toBeNull();
  });

  it("a half-typed new address comes back as a new address, not under a saved one", () => {
    const restored = resolveCheckoutDraft(draft({}), "asha", [HOME]);
    expect(restored?.addressId).toBeNull();
    expect(restored?.values).toMatchObject({ line1: "5 Typed Street", city: "Pune", saveAddress: true });
  });

  it("every address field is set, blanks included — so the saved address's line 2 can't stay behind", () => {
    const values: Record<string, unknown> = { ...TYPED };
    delete values.line2;
    expect(resolveCheckoutDraft(draft({ values }), "asha", [HOME])?.values.line2).toBe("");
  });

  it("with a saved address ticked, its CURRENT details win over what the draft remembered", () => {
    const old = { ...HOME, line1: "12 Old Road", gstNumber: "29ABCDE1234F1Z5" };
    const restored = resolveCheckoutDraft(draft({ addressId: "home", values: old }), "asha", [HOME]);
    expect(restored?.addressId).toBe("home");
    expect(restored?.values).toMatchObject({ line1: "12 New Road", gstNumber: "29ABCDE1234F1Z5" });
  });

  it("a saved address deleted since is forgotten", () => {
    expect(resolveCheckoutDraft(draft({ addressId: "gone" }), "asha", [HOME])).toBeNull();
  });

  it("an untouched new-address form doesn't hide the saved addresses", () => {
    const blank = { fullName: "", phone: "", line1: "", line2: " ", city: "", state: "", pincode: "" };
    expect(resolveCheckoutDraft(draft({ values: blank }), "asha", [HOME])).toBeNull();
  });

  it("never restores the email — it is the signed-in account's", () => {
    expect(resolveCheckoutDraft(draft({}), "asha", [])?.values).not.toHaveProperty("email");
  });

  it.each([null, "", "{", "null", "[]", JSON.stringify({ customerId: "asha" })])("ignores a missing or broken draft: %s", (raw) => {
    expect(resolveCheckoutDraft(raw, "asha", [HOME])).toBeNull();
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
    writeCheckoutDraft("asha", null, TYPED);
    expect(readCheckoutDraft("asha", [])?.values.line1).toBe("5 Typed Street");
  });

  it("the next customer on this browser sees nothing, and the first one's details are wiped", () => {
    writeCheckoutDraft("asha", null, TYPED);
    expect(readCheckoutDraft("ravi", [])).toBeNull();
    expect(store.size).toBe(0);
  });

  it("clear removes it", () => {
    writeCheckoutDraft("asha", null, TYPED);
    clearCheckoutDraft();
    expect(store.size).toBe(0);
  });
});
