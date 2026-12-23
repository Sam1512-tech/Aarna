import { describe, expect, it } from "vitest";
import { findSameAddress, isSameAddress, type MatchableAddress } from "./address-match";

const BASE: MatchableAddress = {
  fullName: "Asha Rao",
  phone: "9876543210",
  line1: "12, 3rd Cross, Indiranagar",
  line2: "Near the park",
  city: "Bengaluru",
  state: "Karnataka",
  pincode: "560038",
};

describe("isSameAddress", () => {
  it("is true for the identical address", () => {
    expect(isSameAddress(BASE, { ...BASE })).toBe(true);
  });

  it("ignores case, extra spaces and the way the phone number is typed", () => {
    expect(
      isSameAddress(BASE, {
        ...BASE,
        fullName: "  asha   RAO ",
        phone: "+91 98765-43210",
        line1: "12, 3rd cross,  indiranagar",
        city: "BENGALURU",
      }),
    ).toBe(true);
  });

  it("treats a missing line 2 and an empty one as the same", () => {
    expect(isSameAddress({ ...BASE, line2: undefined }, { ...BASE, line2: "" })).toBe(true);
    expect(isSameAddress({ ...BASE, line2: null }, { ...BASE, line2: "  " })).toBe(true);
  });

  it.each([
    ["name", { fullName: "Asha Rao K" }],
    ["phone", { phone: "9876543211" }],
    ["line 1", { line1: "13, 3rd Cross, Indiranagar" }],
    ["line 2", { line2: "Behind the park" }],
    ["city", { city: "Mysuru" }],
    ["state", { state: "Tamil Nadu" }],
    ["pincode", { pincode: "560039" }],
  ])("is false when only the %s differs", (_label, change) => {
    expect(isSameAddress(BASE, { ...BASE, ...change })).toBe(false);
  });

  it("compares a number that isn't a valid mobile by its digits", () => {
    expect(isSameAddress({ ...BASE, phone: "080 1234 5678" }, { ...BASE, phone: "08012345678" })).toBe(true);
    expect(isSameAddress({ ...BASE, phone: "080 1234 5678" }, { ...BASE, phone: "08012345679" })).toBe(false);
  });
});

describe("findSameAddress", () => {
  it("returns the first matching saved address, or null", () => {
    const saved = [
      { ...BASE, id: "a", pincode: "560001" },
      { ...BASE, id: "b" },
      { ...BASE, id: "c" },
    ];
    expect(findSameAddress(saved, BASE)?.id).toBe("b");
    expect(findSameAddress(saved, { ...BASE, city: "Pune" })).toBeNull();
    expect(findSameAddress([], BASE)).toBeNull();
  });
});
