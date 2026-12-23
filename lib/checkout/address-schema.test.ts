import { describe, expect, it } from "vitest";
import { shippingAddressSchema, withNormalizedPhone } from "./address-schema";

const VALID_ADDRESS = {
  fullName: "Arpitha Abhishek",
  phone: "9876543210",
  line1: "No. 3571, 1st H Cross",
  line2: "Giri Nagar",
  city: "Bengaluru",
  state: "Karnataka",
  pincode: "560085",
};

describe("shippingAddressSchema", () => {
  it("accepts a well-formed address", () => {
    expect(shippingAddressSchema.safeParse(VALID_ADDRESS).success).toBe(true);
  });

  it("accepts a well-formed address with no line2 (optional)", () => {
    const { line2: _line2, ...rest } = VALID_ADDRESS;
    expect(shippingAddressSchema.safeParse(rest).success).toBe(true);
  });

  it("rejects a missing state — this is the exact field that crashed invoice generation", () => {
    const { state: _state, ...rest } = VALID_ADDRESS;
    const result = shippingAddressSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it("rejects an empty-string state", () => {
    const result = shippingAddressSchema.safeParse({ ...VALID_ADDRESS, state: "" });
    expect(result.success).toBe(false);
  });

  it("rejects a whitespace-only state (trimmed to empty)", () => {
    const result = shippingAddressSchema.safeParse({ ...VALID_ADDRESS, state: "   " });
    expect(result.success).toBe(false);
  });

  it("rejects a pincode that isn't exactly 6 digits", () => {
    expect(shippingAddressSchema.safeParse({ ...VALID_ADDRESS, pincode: "1234" }).success).toBe(false);
    expect(shippingAddressSchema.safeParse({ ...VALID_ADDRESS, pincode: "abcdef" }).success).toBe(false);
  });

  it("rejects a missing line1", () => {
    const { line1: _line1, ...rest } = VALID_ADDRESS;
    expect(shippingAddressSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects a missing fullName or city", () => {
    const { fullName: _fullName, ...withoutName } = VALID_ADDRESS;
    expect(shippingAddressSchema.safeParse(withoutName).success).toBe(false);
    const { city: _city, ...withoutCity } = VALID_ADDRESS;
    expect(shippingAddressSchema.safeParse(withoutCity).success).toBe(false);
  });

  it("doesn't police names or street text — only that they are present", () => {
    expect(shippingAddressSchema.safeParse({ ...VALID_ADDRESS, fullName: "X" }).success).toBe(true);
    expect(shippingAddressSchema.safeParse({ ...VALID_ADDRESS, line1: "1" }).success).toBe(true);
  });

  it.each(["9876543210", "98765 43210", "+91 98765-43210", "919876543210", "09876543210", "  9876543210  "])(
    "accepts the mobile number typed as %j",
    (phone) => {
      expect(shippingAddressSchema.safeParse({ ...VALID_ADDRESS, phone }).success).toBe(true);
    },
  );

  it.each(["123", "5876543210", "98765432", "98765432100", "011 2345 6789", "abcdefghij", "+1 415 555 0100"])(
    "rejects %j as a phone number, with a message the customer can act on",
    (phone) => {
      const r = shippingAddressSchema.safeParse({ ...VALID_ADDRESS, phone });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.issues[0]?.message).toBe("Enter a valid 10-digit Indian mobile number");
    },
  );

  it("an empty phone still says it is required (not the format message)", () => {
    const r = shippingAddressSchema.safeParse({ ...VALID_ADDRESS, phone: "   " });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]?.message).toBe("Phone number is required");
  });
});

describe("withNormalizedPhone", () => {
  it.each([
    ["+91 98765-43210", "9876543210"],
    ["98765 43210", "9876543210"],
    ["919876543210", "9876543210"],
    ["09876543210", "9876543210"],
    ["9876543210", "9876543210"],
  ])("turns %j into the bare 10 digits", (typed, stored) => {
    expect(withNormalizedPhone({ ...VALID_ADDRESS, phone: typed }).phone).toBe(stored);
  });

  it("leaves every other field alone", () => {
    expect(withNormalizedPhone({ ...VALID_ADDRESS, phone: "+91 98765 43210" })).toEqual(VALID_ADDRESS);
  });

  it("leaves a number that isn't a valid mobile untouched (validation is what rejects it)", () => {
    expect(withNormalizedPhone({ ...VALID_ADDRESS, phone: "123" }).phone).toBe("123");
  });
});
