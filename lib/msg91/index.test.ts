import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Msg91Error, sendOtpSms } from "./index";

const input = {
  authKey: "SECRET-AUTH-KEY",
  templateId: "tmpl-123",
  mobile: "9876543210",
  code: "482913",
  expiryMinutes: 10,
};

/** The error a promise rejects with — fails the test if it resolves instead. */
async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected the promise to reject, but it resolved");
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("sendOtpSms", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("resolves when MSG91 explicitly reports success", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ type: "success", request_id: "abc" }));
    await expect(sendOtpSms(input)).resolves.toBeUndefined();
  });

  it("sends our own code, the 91-prefixed number and the template — with the auth key in a HEADER, not the URL", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ type: "success" }));
    await sendOtpSms(input);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://control.msg91.com");
    expect(parsed.pathname).toBe("/api/v5/otp");
    expect(parsed.searchParams.get("mobile")).toBe("919876543210");
    expect(parsed.searchParams.get("otp")).toBe("482913");
    expect(parsed.searchParams.get("template_id")).toBe("tmpl-123");
    expect(parsed.searchParams.get("otp_expiry")).toBe("10");
    expect(url).not.toContain("SECRET-AUTH-KEY");
    expect(url).not.toContain("authkey");
    expect((init.headers as Record<string, string>).authkey).toBe("SECRET-AUTH-KEY");
    expect(init.method).toBe("POST");
  });

  // The documented error cases ("no number", "template incorrect") come back
  // as HTTP 200 — an HTTP-OK is not an accepted SMS.
  it("REJECTS an HTTP 200 whose body says error", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ type: "error", message: "Template ID not found" }, 200));
    await expect(sendOtpSms(input)).rejects.toThrow(Msg91Error);
    await expect(sendOtpSms(input)).rejects.toThrow(/Template ID not found/);
  });

  it("REJECTS an HTTP 200 with no recognisable body", async () => {
    fetchMock.mockImplementation(async () => new Response("<html>gateway</html>", { status: 200 }));
    await expect(sendOtpSms(input)).rejects.toThrow(Msg91Error);
    fetchMock.mockImplementation(async () => new Response("", { status: 200 }));
    await expect(sendOtpSms(input)).rejects.toThrow(Msg91Error);
    fetchMock.mockImplementation(async () => jsonResponse({ message: "ok" }, 200));
    await expect(sendOtpSms(input)).rejects.toThrow(Msg91Error);
  });

  it("REJECTS a non-2xx response even if the body claims success", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ type: "success" }, 500));
    await expect(sendOtpSms(input)).rejects.toThrow(Msg91Error);
    fetchMock.mockImplementation(async () => jsonResponse({ type: "error", message: "Authentication failure" }, 401));
    await expect(sendOtpSms(input)).rejects.toThrow(Msg91Error);
  });

  it("turns a network failure into a Msg91Error", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(sendOtpSms(input)).rejects.toThrow(Msg91Error);
  });

  it("turns a timeout into a Msg91Error", async () => {
    const err = new Error("timed out");
    err.name = "TimeoutError";
    fetchMock.mockRejectedValue(err);
    await expect(sendOtpSms(input)).rejects.toThrow(/timed out/);
  });

  it("never leaks the code, the auth key or the number into an error", async () => {
    const leaky = new Error(`request to https://x/api/v5/otp?otp=482913&mobile=919876543210 failed`);
    fetchMock.mockRejectedValue(leaky);
    const err = await rejection(sendOtpSms(input));
    expect(String(err.message)).not.toContain("482913");
    expect(String(err.message)).not.toContain("9876543210");
    expect(String(err.message)).not.toContain("SECRET-AUTH-KEY");

    fetchMock.mockImplementation(async () => jsonResponse({ type: "error", message: "bad" }));
    const err2 = await rejection(sendOtpSms(input));
    expect(String(err2.message)).not.toContain("482913");
    expect(String(err2.message)).not.toContain("SECRET-AUTH-KEY");
  });

  it("honours MSG91_BASE_URL outside production (for local fakes)…", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("MSG91_BASE_URL", "http://localhost:4010/");
    fetchMock.mockImplementation(async () => jsonResponse({ type: "success" }));
    await sendOtpSms(input);
    expect((fetchMock.mock.calls[0][0] as string).startsWith("http://localhost:4010/api/v5/otp?")).toBe(true);
  });

  it("…but IGNORES it in production, so a stray env var can't redirect the auth key", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MSG91_BASE_URL", "http://evil.example");
    fetchMock.mockImplementation(async () => jsonResponse({ type: "success" }));
    await sendOtpSms(input);
    expect((fetchMock.mock.calls[0][0] as string).startsWith("https://control.msg91.com/api/v5/otp?")).toBe(true);
  });
});
