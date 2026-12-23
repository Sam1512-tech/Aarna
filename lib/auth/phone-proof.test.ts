/**
 * The "this browser proved this number" cookie (lib/auth/phone-proof.ts). It is
 * the only thing connecting the SMS step to the email step, so what matters is
 * what it REFUSES: another secret, another number, a changed expiry, a
 * truncated or hand-built value, and anything past its lifetime.
 */
import { describe, expect, it } from "vitest";
import { PHONE_PROOF_TTL_SECONDS, readPhoneProof, signPhoneProof } from "./phone-proof";

const SECRET = "s".repeat(48);
const PHONE = "9876543210";
const NOW = 1_800_000_000_000;

describe("phone proof cookie", () => {
  it("round-trips: a freshly signed proof reads back as the number it was signed for", () => {
    expect(readPhoneProof(SECRET, signPhoneProof(SECRET, PHONE, NOW), NOW)).toBe(PHONE);
  });

  it("is valid for exactly its lifetime and not a millisecond longer", () => {
    const token = signPhoneProof(SECRET, PHONE, NOW);
    const ttl = PHONE_PROOF_TTL_SECONDS * 1000;
    expect(readPhoneProof(SECRET, token, NOW + ttl - 1)).toBe(PHONE);
    expect(readPhoneProof(SECRET, token, NOW + ttl)).toBeNull();
    expect(readPhoneProof(SECRET, token, NOW + ttl + 60_000)).toBeNull();
  });

  it("is signed with the server secret: another secret can neither read nor forge it", () => {
    const token = signPhoneProof(SECRET, PHONE, NOW);
    expect(readPhoneProof("t".repeat(48), token, NOW)).toBeNull();
    const forged = signPhoneProof("t".repeat(48), PHONE, NOW);
    expect(readPhoneProof(SECRET, forged, NOW)).toBeNull();
  });

  it("can't be repointed at another number or given a longer life — any edit breaks the signature", () => {
    const [v, phone, expiry, nonce, mac] = signPhoneProof(SECRET, PHONE, NOW).split(".");
    expect(phone).toBe(PHONE);
    expect(readPhoneProof(SECRET, [v, "9123456780", expiry, nonce, mac].join("."), NOW)).toBeNull();
    expect(readPhoneProof(SECRET, [v, phone, String(Number(expiry) + 3_600_000), nonce, mac].join("."), NOW)).toBeNull();
    expect(readPhoneProof(SECRET, [v, phone, expiry, "0".repeat(16), mac].join("."), NOW)).toBeNull();
    expect(readPhoneProof(SECRET, [v, phone, expiry, nonce, "0".repeat(64)].join("."), NOW)).toBeNull();
  });

  it("each signing is distinct (random nonce) but every one verifies", () => {
    const a = signPhoneProof(SECRET, PHONE, NOW);
    const b = signPhoneProof(SECRET, PHONE, NOW);
    expect(a).not.toBe(b);
    expect(readPhoneProof(SECRET, a, NOW)).toBe(PHONE);
    expect(readPhoneProof(SECRET, b, NOW)).toBe(PHONE);
  });

  it("refuses anything malformed — never throws", () => {
    const good = signPhoneProof(SECRET, PHONE, NOW);
    for (const bad of [
      undefined,
      null,
      "",
      "garbage",
      "v1.9876543210",
      good.slice(0, -1),
      `${good}.extra`,
      good.replace("v1", "v2"),
      good.replace(PHONE, "12345"),
      "....",
    ]) {
      expect(readPhoneProof(SECRET, bad as string | null | undefined, NOW), String(bad)).toBeNull();
    }
  });

  it("carries only the number — no code, no account id, no email", () => {
    const token = signPhoneProof(SECRET, PHONE, NOW);
    expect(token).toMatch(/^v1\.\d{10}\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
  });
});
