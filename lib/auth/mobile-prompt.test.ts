import { describe, expect, it } from "vitest";
import {
  MOBILE_PROMPT_SNOOZE_DAYS,
  MOBILE_PROMPT_SNOOZE_SECONDS,
  isAccountProfilePath,
  isMobilePromptDue,
  isMobilePromptSnoozed,
} from "@/lib/auth/mobile-prompt";

describe("isMobilePromptSnoozed", () => {
  it("is snoozed only when the cookie holds THIS customer's id", () => {
    expect(isMobilePromptSnoozed("cust-1", "cust-1")).toBe(true);
  });

  it("is not snoozed for another customer's cookie (a shared browser), a missing cookie or an empty one", () => {
    expect(isMobilePromptSnoozed("cust-2", "cust-1")).toBe(false);
    expect(isMobilePromptSnoozed(undefined, "cust-1")).toBe(false);
    expect(isMobilePromptSnoozed("", "")).toBe(false);
  });
});

describe("isMobilePromptDue", () => {
  it("is due for a customer with no verified number who is not an admin", () => {
    expect(isMobilePromptDue({ isAdmin: false, hasVerifiedPhone: false })).toBe(true);
  });

  it("is not due once a number is verified", () => {
    expect(isMobilePromptDue({ isAdmin: false, hasVerifiedPhone: true })).toBe(false);
  });

  it("is never due for an admin (admin accounts are never linked to a number)", () => {
    expect(isMobilePromptDue({ isAdmin: true, hasVerifiedPhone: false })).toBe(false);
    expect(isMobilePromptDue({ isAdmin: true, hasVerifiedPhone: true })).toBe(false);
  });
});

describe("isAccountProfilePath", () => {
  it("matches the profile page and anything under it", () => {
    expect(isAccountProfilePath("/account/profile")).toBe(true);
    expect(isAccountProfilePath("/account/profile/")).toBe(true);
    expect(isAccountProfilePath("/account/profile/edit")).toBe(true);
  });

  it("does not match other account pages, even ones whose name merely starts the same", () => {
    expect(isAccountProfilePath("/account")).toBe(false);
    expect(isAccountProfilePath("/account/orders")).toBe(false);
    expect(isAccountProfilePath("/account/profile-photo")).toBe(false);
    expect(isAccountProfilePath("/account/profiles")).toBe(false);
  });
});

describe("snooze length", () => {
  it("is 14 days, in seconds", () => {
    expect(MOBILE_PROMPT_SNOOZE_DAYS).toBe(14);
    expect(MOBILE_PROMPT_SNOOZE_SECONDS).toBe(14 * 24 * 60 * 60);
  });
});
