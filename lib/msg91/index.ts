/**
 * MSG91 SMS courier for login codes.
 *
 * We only use MSG91 to DELIVER a code we generated ourselves (its SendOTP
 * endpoint accepts our own value in the `otp` parameter) — we never call its
 * Verify endpoint, so a quirk in MSG91's verification can't affect who gets
 * signed in. Docs: https://docs.msg91.com/otp/sendotp
 *
 * Two facts from those docs shape this file:
 *   1. The DLT-registered template must contain the `##OTP##` variable.
 *   2. The documented success AND failure responses (no number, wrong
 *      template id…) both come back as HTTP 200 — only the JSON body says
 *      which. So an HTTP-OK is NOT proof the SMS was accepted; we require the
 *      body to say `type: "success"` explicitly (same lesson as Delhivery's
 *      createShipment, PR #245).
 *
 * Security notes: the auth key goes in a header (never the URL, which ends up
 * in logs), and no error thrown from here ever contains the code or the full
 * phone number.
 */

const DEFAULT_BASE_URL = "https://control.msg91.com";
const REQUEST_TIMEOUT_MS = 10_000;

export class Msg91Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Msg91Error";
  }
}

export interface SendOtpSmsInput {
  authKey: string;
  templateId: string;
  /** Bare 10-digit Indian mobile number — "91" is added here. */
  mobile: string;
  code: string;
  expiryMinutes: number;
}

function baseUrl(): string {
  // The override exists so local end-to-end tests can point at a fake MSG91
  // that captures the code. It is deliberately ignored in production builds:
  // honouring it there would let a stray env var redirect the auth key to
  // another host.
  if (process.env.NODE_ENV !== "production") {
    const override = process.env.MSG91_BASE_URL?.trim();
    if (override) return override.replace(/\/+$/, "");
  }
  return DEFAULT_BASE_URL;
}

/** Sends `code` to `mobile`. Resolves only when MSG91 explicitly reports success; throws Msg91Error otherwise. */
export async function sendOtpSms(input: SendOtpSmsInput): Promise<void> {
  const query = new URLSearchParams({
    template_id: input.templateId,
    mobile: `91${input.mobile}`,
    otp: input.code,
    otp_expiry: String(input.expiryMinutes),
    realTimeResponse: "1",
  });

  let res: Response;
  try {
    res = await fetch(`${baseUrl()}/api/v5/otp?${query.toString()}`, {
      method: "POST",
      headers: {
        authkey: input.authKey,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: "{}",
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // Deliberately not including `err` — fetch errors can embed the request URL (which contains the code).
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new Msg91Error(timedOut ? "MSG91 request timed out" : "MSG91 request failed (network)");
  }

  const raw = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }

  const type =
    body && typeof body === "object" && "type" in body
      ? (body as { type?: unknown }).type
      : undefined;

  if (!res.ok || type !== "success") {
    const reason =
      body && typeof body === "object" && "message" in body && typeof (body as { message?: unknown }).message === "string"
        ? (body as { message: string }).message.slice(0, 160)
        : "no reason given";
    throw new Msg91Error(`MSG91 did not accept the SMS (HTTP ${res.status}): ${reason}`);
  }
}
