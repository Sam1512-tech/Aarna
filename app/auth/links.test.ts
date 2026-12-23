/**
 * Where the links in our emails land: /auth/confirm (password reset) and
 * /auth/callback (everything else). Supabase and the database are faked.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  user: { id: "u1", email: "asha@example.com" } as null | { id: string; email: string },
  error: null as null | { code?: string; message: string },
  verified: [] as unknown[],
  signedIn: [] as string[],
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      verifyOtp: async (args: unknown) => {
        h.verified.push(args);
        return { data: { user: h.error ? null : h.user }, error: h.error };
      },
      exchangeCodeForSession: async () => ({ data: { user: h.error ? null : h.user }, error: h.error }),
    },
  }),
}));
vi.mock("@/lib/auth/after-sign-in", () => ({
  afterSignIn: async (user: { id: string }) => void h.signedIn.push(user.id),
}));

import { GET as callback } from "./callback/route";
import { GET as confirm } from "./confirm/route";

const SITE = "https://shopaarna.in";
const open = (path: string, cookie?: string) =>
  new NextRequest(`${SITE}${path}`, cookie ? { headers: { cookie } } : undefined);
const target = (res: Response) => res.headers.get("location");

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://proj.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", SITE);
  h.error = null;
  h.verified = [];
  h.signedIn = [];
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("/auth/confirm — the password-reset link", () => {
  it("signs the person in from the link alone and opens the new-password page", async () => {
    const res = await confirm(open("/auth/confirm?token_hash=abc&type=recovery"));
    expect(h.verified).toEqual([{ type: "recovery", token_hash: "abc" }]);
    expect(target(res)).toBe(`${SITE}/reset-password`);
    expect(h.signedIn).toEqual(["u1"]);
  });

  it("a used or expired link goes to Supabase's own page, which knows why", async () => {
    h.error = { code: "otp_expired", message: "Email link is invalid or has expired" };
    const res = await confirm(open("/auth/confirm?token_hash=abc&type=recovery"));
    const to = new URL(target(res)!);
    expect(to.origin + to.pathname).toBe("https://proj.supabase.co/auth/v1/verify");
    expect(Object.fromEntries(to.searchParams)).toEqual({
      token: "abc",
      type: "recovery",
      redirect_to: `${SITE}/auth/callback?next=/reset-password`,
    });
    expect(h.signedIn).toEqual([]);
  });

  it("is for password resets only", async () => {
    for (const query of ["", "?token_hash=abc", "?type=recovery", "?token_hash=abc&type=email", "?token_hash=abc&type=signup"]) {
      expect(target(await confirm(open(`/auth/confirm${query}`)))).toBe(`${SITE}/login?error=missing_code`);
    }
    expect(h.verified).toEqual([]);
  });
});

describe("/auth/callback — after confirming a new account", () => {
  it("takes them back to where they were heading, once", async () => {
    const res = await callback(open("/auth/callback?code=x", "aarna_after_confirm=%2Fcheckout"));
    expect(target(res)).toBe(`${SITE}/checkout`);
    expect(res.headers.get("set-cookie")).toMatch(/aarna_after_confirm=;.*Path=\/auth\/callback.*Max-Age=0/i);
  });

  it("with nothing remembered (another browser, a day later): the account page", async () => {
    expect(target(await callback(open("/auth/callback?code=x")))).toBe(`${SITE}/account`);
  });

  it("an address in the link wins — a password reset or Google never lands on /checkout by accident", async () => {
    const note = "aarna_after_confirm=%2Fcheckout";
    expect(target(await callback(open("/auth/callback?code=x&next=/reset-password", note)))).toBe(`${SITE}/reset-password`);
    expect(target(await callback(open("/auth/callback?code=x&type=recovery", note)))).toBe(`${SITE}/reset-password`);
    expect(target(await callback(open("/auth/callback?code=x&next=/shop", note)))).toBe(`${SITE}/shop`);
  });

  it("a tampered note can't send anyone to another website", async () => {
    const res = await callback(open("/auth/callback?code=x", "aarna_after_confirm=https%3A%2F%2Fevil.example"));
    expect(target(res)).toBe(`${SITE}/account`);
  });
});
