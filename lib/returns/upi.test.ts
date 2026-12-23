import { describe, expect, it } from "vitest";
import { upiIdProblem } from "./upi";

describe("upiIdProblem", () => {
  it.each([
    "priya@okhdfcbank",
    "priya.sharma-1@ybl",
    "9876543210@paytm",
    "PRIYA@OkSBI",
    "  priya@upi  ",
    "123456789012@HDFC0001234.ifsc.npci",
  ])("accepts %s", (id) => {
    expect(upiIdProblem(id)).toBeNull();
  });

  it.each(["", "   ", null, undefined])("accepts a blank one (%j): it's optional", (id) => {
    expect(upiIdProblem(id)).toBeNull();
  });

  it.each([
    "priya@gmail.com",
    "priya@yahoo.co.in",
    "9876543210",
    "priya",
    "@okhdfcbank",
    "priya@",
    "priya sharma@ybl",
    "priya@ok@ybl",
    "123456789012@HDFC0001234.ifsc.com",
    `${"p".repeat(60)}@ybl`,
  ])("refuses %s and shows what one looks like", (id) => {
    expect(upiIdProblem(id)).toMatch(/name@okhdfcbank/);
  });
});
