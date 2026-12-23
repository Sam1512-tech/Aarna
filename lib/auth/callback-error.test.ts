import { AuthPKCECodeVerifierMissingError } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { callbackErrorCode } from "./callback-error";

describe("callbackErrorCode", () => {
  it("a link opened in another browser is not called expired — checked against the library's own error", () => {
    const { code } = new AuthPKCECodeVerifierMissingError();
    expect(callbackErrorCode({ exchangeCode: code as string })).toBe("other_browser");
    expect(callbackErrorCode({ exchangeCode: code as string, isPasswordReset: true })).toBe("reset_other_browser");
  });

  it("a failed Google sign-in is never explained as an email link", () => {
    const { code } = new AuthPKCECodeVerifierMissingError();
    expect(callbackErrorCode({ exchangeCode: code as string, isGoogle: true })).toBe("google_failed");
    expect(callbackErrorCode({ supabaseCode: null, isGoogle: true })).toBe("google_failed"); // cancelled at Google
  });

  it("any other failed exchange is an expired or used link", () => {
    expect(callbackErrorCode({ exchangeCode: "flow_state_expired" })).toBe("verification_failed");
    expect(callbackErrorCode({ exchangeCode: "unknown", isPasswordReset: true })).toBe("verification_failed");
  });

  it("an expired link arrives with no code but a reason; nothing at all is an incomplete link", () => {
    expect(callbackErrorCode({ supabaseCode: "otp_expired" })).toBe("verification_failed");
    expect(callbackErrorCode({ supabaseCode: null })).toBe("missing_code");
  });
});
