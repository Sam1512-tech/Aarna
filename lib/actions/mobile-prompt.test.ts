import { beforeEach, describe, expect, it, vi } from "vitest";
import { MOBILE_PROMPT_COOKIE, MOBILE_PROMPT_SNOOZE_SECONDS } from "@/lib/auth/mobile-prompt";

const h = vi.hoisted(() => ({
  customer: { id: "cust-1", email: "asha@example.com" } as { id: string; email: string } | null,
  set: [] as Array<{ name: string; value: string; options: Record<string, unknown> }>,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: (name: string, value: string, options: Record<string, unknown>) => h.set.push({ name, value, options }),
  }),
}));
vi.mock("@/lib/actions/auth", () => ({ getCurrentCustomer: async () => h.customer }));

describe("snoozeMobilePrompt", () => {
  beforeEach(() => {
    h.customer = { id: "cust-1", email: "asha@example.com" };
    h.set = [];
  });

  it("remembers 'Not now' for this customer, for the snooze length, on the account pages only", async () => {
    const { snoozeMobilePrompt } = await import("@/lib/actions/mobile-prompt");
    expect(await snoozeMobilePrompt()).toEqual({ ok: true });
    expect(h.set).toHaveLength(1);
    expect(h.set[0].name).toBe(MOBILE_PROMPT_COOKIE);
    expect(h.set[0].value).toBe("cust-1");
    expect(h.set[0].options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/account",
      maxAge: MOBILE_PROMPT_SNOOZE_SECONDS,
    });
  });

  it("sets nothing for someone who isn't signed in", async () => {
    h.customer = null;
    const { snoozeMobilePrompt } = await import("@/lib/actions/mobile-prompt");
    expect(await snoozeMobilePrompt()).toEqual({ ok: false });
    expect(h.set).toHaveLength(0);
  });
});
