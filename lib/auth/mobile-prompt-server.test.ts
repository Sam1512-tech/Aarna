import { beforeEach, describe, expect, it, vi } from "vitest";
import { MOBILE_PROMPT_COOKIE } from "@/lib/auth/mobile-prompt";

// Everything outside the decision is faked: the switch, the cookie jar, the two lookups.
const h = vi.hoisted(() => ({
  enabled: true,
  cookieValue: undefined as string | undefined,
  isAdmin: false as boolean,
  phone: null as string | null,
  adminCalls: 0,
  adminArgs: [] as unknown[][],
  phoneCalls: 0,
  lookup: "ok" as "ok" | "reject" | "hang",
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === MOBILE_PROMPT_COOKIE && h.cookieValue !== undefined ? { value: h.cookieValue } : undefined,
  }),
}));
vi.mock("@/lib/auth/phone", () => ({ isPhoneLoginEnabled: () => h.enabled }));
vi.mock("@/lib/db/queries/phone-login", () => ({
  isAdminAccount: async (...args: unknown[]) => {
    h.adminCalls += 1;
    h.adminArgs.push(args);
    if (h.lookup === "reject") throw new Error("db down");
    if (h.lookup === "hang") return new Promise<boolean>(() => {});
    return h.isAdmin;
  },
  getVerifiedPhone: async () => {
    h.phoneCalls += 1;
    return h.phone;
  },
}));

const CUSTOMER = { id: "cust-1", email: "asha@example.com" };

async function run() {
  const { shouldShowMobilePrompt } = await import("@/lib/auth/mobile-prompt-server");
  return shouldShowMobilePrompt(CUSTOMER);
}

describe("shouldShowMobilePrompt", () => {
  beforeEach(() => {
    h.enabled = true;
    h.cookieValue = undefined;
    h.isAdmin = false;
    h.phone = null;
    h.adminCalls = 0;
    h.adminArgs = [];
    h.phoneCalls = 0;
    h.lookup = "ok";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("shows for a signed-in customer with no verified number — asking about THIS customer's id and email", async () => {
    expect(await run()).toBe(true);
    expect(h.adminArgs).toEqual([[CUSTOMER.id, CUSTOMER.email]]);
  });

  it("does not show once they have a verified number", async () => {
    h.phone = "919876543210";
    expect(await run()).toBe(false);
  });

  it("does not show for an admin account", async () => {
    h.isAdmin = true;
    expect(await run()).toBe(false);
  });

  it("does not show — and asks the database nothing — while mobile sign-in is switched off", async () => {
    h.enabled = false;
    expect(await run()).toBe(false);
    expect(h.adminCalls + h.phoneCalls).toBe(0);
  });

  it("does not show — and asks the database nothing — after this customer chose 'Not now'", async () => {
    h.cookieValue = CUSTOMER.id;
    expect(await run()).toBe(false);
    expect(h.adminCalls + h.phoneCalls).toBe(0);
  });

  it("still shows when the 'Not now' cookie belongs to someone else on the same browser", async () => {
    h.cookieValue = "someone-else";
    expect(await run()).toBe(true);
  });

  it("never breaks the page: a failing lookup means no nudge, not an error", async () => {
    h.lookup = "reject";
    await expect(run()).resolves.toBe(false);
  });

  it("never stalls the page: a hung lookup gives up after a moment and shows no nudge", async () => {
    vi.useFakeTimers();
    try {
      h.lookup = "hang";
      const pending = run();
      await vi.advanceTimersByTimeAsync(2000);
      await expect(pending).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
