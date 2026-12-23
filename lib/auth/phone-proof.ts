/**
 * "This browser just proved it holds this mobile number" — the one piece of
 * state that connects the two halves of first-time mobile sign-in:
 *
 *   1. SMS code typed correctly for a number that isn't linked to any account
 *      → we hand the browser a signed, short-lived, HttpOnly cookie carrying
 *        that number (lib/actions/phone-auth.ts);
 *   2. the visitor then adds an email and types the code we mail them → in the
 *      SAME server action that checks that email code, the number in the cookie
 *      is linked to the account the email belongs to
 *      (lib/actions/phone-email-link.ts).
 *
 * Why a signed cookie and not a database row: nothing here needs to outlive
 * 10 minutes or be queried, and a cookie ties the proof to the browser that
 * earned it — another browser can't present it. It carries only the number
 * (never a code, never an account id) and is useless without the matching email
 * proof, because the link is only ever made for the account whose email code
 * was just verified.
 *
 * Server-only: reads the same secret that keys the SMS-code hash (a different
 * message prefix, so one can never stand in for the other). The pure functions
 * take the clock and the nonce as arguments so they can be tested.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PHONE_PROOF_COOKIE = "aarna_phone_proof";
/** How long a proven number can wait for the email step to finish. */
export const PHONE_PROOF_TTL_SECONDS = 10 * 60;

const VERSION = "v1";

function mac(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(`phone-proof:${payload}`).digest("hex");
}

/** `v1.<10-digit number>.<expiry ms>.<nonce>.<hmac>` — only digits, letters and dots, safe in a cookie. */
export function signPhoneProof(
  secret: string,
  phone: string,
  nowMs: number = Date.now(),
  nonce: string = randomBytes(8).toString("hex"),
): string {
  const payload = `${VERSION}.${phone}.${nowMs + PHONE_PROOF_TTL_SECONDS * 1000}.${nonce}`;
  return `${payload}.${mac(secret, payload)}`;
}

/** The proven number, or null if the token is malformed, tampered with, signed with another secret, or expired. */
export function readPhoneProof(
  secret: string,
  token: string | undefined | null,
  nowMs: number = Date.now(),
): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 5) return null;
  const [version, phone, expiry, nonce, givenMac] = parts;
  if (version !== VERSION) return null;
  if (!/^[6-9]\d{9}$/.test(phone)) return null;
  if (!/^\d{10,16}$/.test(expiry)) return null;
  if (!/^[0-9a-f]{16}$/.test(nonce)) return null;
  if (!/^[0-9a-f]{64}$/.test(givenMac)) return null;

  const expected = Buffer.from(mac(secret, `${version}.${phone}.${expiry}.${nonce}`), "hex");
  const actual = Buffer.from(givenMac, "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  if (Number(expiry) <= nowMs) return null;
  return phone;
}
