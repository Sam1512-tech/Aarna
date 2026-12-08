import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateOtpCode,
  getPhoneLoginConfig,
  hashOtpCode,
  isPhoneLoginEnabled,
  linkPurpose,
  otpMatches,
  sendFailureTag,
} from "./phone";

const SECRET = "s".repeat(40);

function fullEnv() {
  vi.stubEnv("PHONE_LOGIN_ENABLED", "true");
  vi.stubEnv("MSG91_AUTH_KEY", "auth-key");
  vi.stubEnv("MSG91_OTP_TEMPLATE_ID", "tmpl-1");
  vi.stubEnv("PHONE_OTP_SECRET", SECRET);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://x.supabase.co");
}

describe("getPhoneLoginConfig — the on/off switch", () => {
  beforeEach(() => {
    // Start every test from "nothing configured", whatever the machine's own env says.
    for (const k of [
      "PHONE_LOGIN_ENABLED",
      "MSG91_AUTH_KEY",
      "MSG91_OTP_TEMPLATE_ID",
      "PHONE_OTP_SECRET",
      "SUPABASE_SERVICE_ROLE_KEY",
      "NEXT_PUBLIC_SUPABASE_URL",
    ]) {
      vi.stubEnv(k, "");
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is OFF by default — nothing configured", () => {
    expect(getPhoneLoginConfig()).toBeNull();
    expect(isPhoneLoginEnabled()).toBe(false);
  });

  it("is ON only when switched on AND fully configured", () => {
    fullEnv();
    expect(getPhoneLoginConfig()).toEqual({
      msg91AuthKey: "auth-key",
      msg91TemplateId: "tmpl-1",
      otpSecret: SECRET,
    });
    expect(isPhoneLoginEnabled()).toBe(true);
  });

  it("stays off without the explicit switch, even if every credential is present", () => {
    fullEnv();
    vi.stubEnv("PHONE_LOGIN_ENABLED", "");
    expect(isPhoneLoginEnabled()).toBe(false);
    vi.stubEnv("PHONE_LOGIN_ENABLED", "yes");
    expect(isPhoneLoginEnabled()).toBe(false);
    vi.stubEnv("PHONE_LOGIN_ENABLED", "TRUE");
    expect(isPhoneLoginEnabled()).toBe(false);
  });

  it.each([
    "MSG91_AUTH_KEY",
    "MSG91_OTP_TEMPLATE_ID",
    "PHONE_OTP_SECRET",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEXT_PUBLIC_SUPABASE_URL",
  ])("stays off when %s is missing", (name) => {
    fullEnv();
    vi.stubEnv(name, "");
    expect(isPhoneLoginEnabled()).toBe(false);
  });

  it("treats a whitespace-only value (a pasted stray newline) as missing", () => {
    fullEnv();
    vi.stubEnv("MSG91_AUTH_KEY", "  \n ");
    expect(isPhoneLoginEnabled()).toBe(false);
  });

  it("refuses a short hashing secret", () => {
    fullEnv();
    vi.stubEnv("PHONE_OTP_SECRET", "too-short");
    expect(isPhoneLoginEnabled()).toBe(false);
  });

  it("trims credentials it does accept", () => {
    fullEnv();
    vi.stubEnv("MSG91_AUTH_KEY", "  auth-key\n");
    expect(getPhoneLoginConfig()?.msg91AuthKey).toBe("auth-key");
  });
});

describe("generateOtpCode", () => {
  it("is always exactly six digits, zero-padded", () => {
    for (let i = 0; i < 2000; i++) {
      expect(generateOtpCode()).toMatch(/^\d{6}$/);
    }
  });

  it("varies (not a constant)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(generateOtpCode());
    expect(seen.size).toBeGreaterThan(150);
  });
});

describe("hashOtpCode / otpMatches", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const phone = "9876543210";
  const hash = hashOtpCode(SECRET, id, phone, "123456");

  it("never contains the code and is a 64-char hex digest", () => {
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain("123456");
  });

  it("accepts the right code", () => {
    expect(otpMatches(SECRET, id, phone, "123456", hash)).toBe(true);
  });

  it("rejects a wrong code", () => {
    expect(otpMatches(SECRET, id, phone, "123457", hash)).toBe(false);
  });

  it("is bound to the number — the same code for another number fails", () => {
    expect(otpMatches(SECRET, id, "9876543211", "123456", hash)).toBe(false);
  });

  it("is bound to the code row — a hash can't be replayed against another row", () => {
    expect(otpMatches(SECRET, "22222222-2222-4222-8222-222222222222", phone, "123456", hash)).toBe(false);
  });

  it("is keyed — a different secret does not verify", () => {
    expect(otpMatches("x".repeat(40), id, phone, "123456", hash)).toBe(false);
  });

  it("treats a corrupt / empty stored value as no match instead of throwing", () => {
    expect(otpMatches(SECRET, id, phone, "123456", "")).toBe(false);
    expect(otpMatches(SECRET, id, phone, "123456", "abc")).toBe(false);
    expect(otpMatches(SECRET, id, phone, "123456", "z".repeat(64))).toBe(false);
  });
});

describe("purpose-bound codes", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const phone = "9876543210";

  it("the default (sign-in) hash is unchanged by the purpose parameter's existence", () => {
    expect(hashOtpCode(SECRET, id, phone, "123456")).toBe(hashOtpCode(SECRET, id, phone, "123456", undefined));
  });

  it("a link code never matches as a sign-in code, nor the reverse, nor for another account", () => {
    const meHash = hashOtpCode(SECRET, id, phone, "123456", linkPurpose("acct-me"));
    expect(otpMatches(SECRET, id, phone, "123456", meHash, linkPurpose("acct-me"))).toBe(true);
    expect(otpMatches(SECRET, id, phone, "123456", meHash)).toBe(false);
    expect(otpMatches(SECRET, id, phone, "123456", meHash, linkPurpose("acct-other"))).toBe(false);
    const signInHash = hashOtpCode(SECRET, id, phone, "123456");
    expect(otpMatches(SECRET, id, phone, "123456", signInHash, linkPurpose("acct-me"))).toBe(false);
  });
});

describe("sendFailureTag", () => {
  it("keeps MSG91's refusal reason but masks any long digit run (a number it may echo)", () => {
    const err = Object.assign(new Error("MSG91 did not accept the SMS (HTTP 200): bad mobile 919876543210"), {
      name: "Msg91Error",
    });
    const tag = sendFailureTag(err);
    expect(tag).toContain("did not accept the SMS");
    expect(tag).not.toContain("9876543210");
  });

  it("any other error is reduced to its name / codes only", () => {
    const err = Object.assign(new Error("Failed query: ... 9876543210"), { code: "XX000" });
    expect(sendFailureTag(err)).not.toContain("9876543210");
  });
});
