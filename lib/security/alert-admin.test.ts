/**
 * emailAdmins recipient logic: an explicit `to` goes to exactly those
 * addresses and never reads the admin list; without `to` it goes to every
 * admin (the behaviour other callers rely on).
 *
 * And an email that wasn't sent leaves a line in the logs: these are often the
 * only sign that something needs a person.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  send: vi.fn(async (_m: unknown): Promise<{ error?: unknown }> => ({})),
  adminRows: [{ email: "a@example.com" }, { email: "b@example.com" }],
  selectCalls: 0,
}));

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: h.send };
  },
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: async () => {
        h.selectCalls++;
        return h.adminRows;
      },
    }),
  },
  schema: { admins: { email: "email" } },
}));

let emailAdmins: typeof import("./alert-admin").emailAdmins;
let alertAdminSuspiciousActivity: typeof import("./alert-admin").alertAdminSuspiciousActivity;

beforeAll(async () => {
  vi.stubEnv("RESEND_API_KEY", "re_test");
  ({ emailAdmins, alertAdminSuspiciousActivity } = await import("./alert-admin"));
});

beforeEach(() => {
  h.send.mockClear();
  vi.restoreAllMocks();
  h.selectCalls = 0;
  h.adminRows = [{ email: "a@example.com" }, { email: "b@example.com" }];
});

const msg = { subject: "s", headline: "h", lines: ["l"] };

describe("emailAdmins recipients", () => {
  it("sends to exactly the addresses in `to`, without reading the admin list", async () => {
    await emailAdmins({ ...msg, to: ["owner@example.com"] });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect((h.send.mock.calls[0][0] as { to: string[] }).to).toEqual(["owner@example.com"]);
    expect(h.selectCalls).toBe(0);
  });

  it("without `to`, sends to every admin", async () => {
    await emailAdmins(msg);
    expect((h.send.mock.calls[0][0] as { to: string[] }).to).toEqual(["a@example.com", "b@example.com"]);
    expect(h.selectCalls).toBe(1);
  });

  it("an empty `to` falls back to every admin rather than silently sending to nobody", async () => {
    await emailAdmins({ ...msg, to: [] });
    expect((h.send.mock.calls[0][0] as { to: string[] }).to).toEqual(["a@example.com", "b@example.com"]);
  });
});

describe("an email that wasn't sent", () => {
  const senders = [
    ["alertAdminSuspiciousActivity", () => alertAdminSuspiciousActivity({ event: "s", detail: "d" })],
    ["emailAdmins", () => emailAdmins(msg)],
  ] as const;

  it.each(senders)("%s: is logged when Resend refuses it, which it reports without throwing", async (_name, run) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = { name: "daily_quota_exceeded", message: "You have reached your daily quota" };
    h.send.mockResolvedValueOnce({ error });
    await run();
    expect(log.mock.calls).toEqual([[expect.stringContaining("not sent"), "s", error]]);

    log.mockClear();
    await run();
    expect(log).not.toHaveBeenCalled();
  });

  it.each(senders)("%s: is logged when there is no admin to send it to", async (_name, run) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.adminRows = [];
    await run();
    expect(h.send).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([[expect.stringContaining("not sent"), "s"]]);
  });
});
