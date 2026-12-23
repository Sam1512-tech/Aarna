import { describe, expect, it } from "vitest";
import { maskIndianMobile, normalizeIndianMobile } from "./phone-format";

describe("normalizeIndianMobile", () => {
  it.each([
    ["9876543210", "9876543210"],
    ["98765 43210", "9876543210"],
    ["98765-43210", "9876543210"],
    ["+91 98765 43210", "9876543210"],
    ["+919876543210", "9876543210"],
    ["919876543210", "9876543210"],
    ["09876543210", "9876543210"],
    ["  (98765) 43210  ", "9876543210"],
    ["6000000000", "6000000000"],
    ["7999999999", "7999999999"],
    ["7975639485", "7975639485"], // starts 79 like an Ahmedabad landline, but is a mobile
    ["8012345678", "8012345678"],
  ])("accepts %j as %s", (input, expected) => {
    expect(normalizeIndianMobile(input)).toBe(expected);
  });

  it.each([
    [""],
    ["abc"],
    ["987654321"], // 9 digits
    ["98765432101"], // 11 digits, doesn't start with the 0 trunk prefix
    ["9876543210123"], // 13 digits
    ["5876543210"], // doesn't start 6-9, so not a mobile number
    ["0876543210"], // 10 digits starting 0
    ["+1 415 555 2671"], // a US number
    ["+44 7911 123456"], // a UK mobile
    ["080 2345 6789"], // a Bengaluru landline
    ["+91 80 4123 4567"],
    ["079 2658 1234"], // an Ahmedabad landline
  ])("rejects %j", (input) => {
    expect(normalizeIndianMobile(input)).toBeNull();
  });

  it("never accepts a number it had to guess at", () => {
    expect(normalizeIndianMobile("12345")).toBeNull();
    expect(normalizeIndianMobile("98765432")).toBeNull();
    expect(normalizeIndianMobile("00919876543210")).toBeNull();
  });
});

describe("maskIndianMobile", () => {
  it("shows only the last four digits", () => {
    expect(maskIndianMobile("9876543210")).toBe("+91 ••••••3210");
    expect(maskIndianMobile("9876543210")).not.toContain("98765");
  });
});
