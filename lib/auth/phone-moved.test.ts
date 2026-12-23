/** The real notifier and the real email template; only Resend and after() are fakes. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  scheduled: [] as Array<() => Promise<void>>,
  afterThrows: false,
  sent: [] as Array<{ to: string; subject: string; html: string }>,
  resendError: null as null | { message: string },
}));

vi.mock("next/server", () => ({
  after: (fn: () => Promise<void>) => {
    if (h.afterThrows) throw new Error("`after` was called outside a request scope");
    h.scheduled.push(fn);
  },
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = {
      send: async (m: { to: string; subject: string; html: string }) => {
        h.sent.push(m);
        return { error: h.resendError };
      },
    };
  },
}));

import { notifyPhoneMoved } from "./phone-moved";

const PHONE = "9876543210";
const OLD = { email: "old@example.com", fullName: "Asha Rao" };
const runScheduled = async () => {
  for (const fn of h.scheduled) await fn();
};

let errorLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "test-key");
  h.scheduled = [];
  h.afterThrows = false;
  h.sent = [];
  h.resendError = null;
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  errorLog.mockRestore();
});

describe("notifyPhoneMoved", () => {
  it("does nothing when the number wasn't anyone else's", () => {
    notifyPhoneMoved(null, PHONE);
    expect(h.scheduled).toHaveLength(0);
  });

  it("emails the PREVIOUS account, after the reply, showing only the last four digits", async () => {
    notifyPhoneMoved(OLD, PHONE);
    expect(h.sent).toHaveLength(0); // nothing sent while the new owner is waiting
    await runScheduled();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].to).toBe("old@example.com");
    expect(h.sent[0].html).toContain("Asha Rao");
    expect(h.sent[0].html).toContain("3210");
    expect(h.sent[0].html).not.toContain(PHONE);
    expect(h.sent[0].html).toContain("https://shopaarna.in/account/profile#mobile-signin");
  });

  it("an account with no name still gets a sensible greeting", async () => {
    notifyPhoneMoved({ ...OLD, fullName: null }, PHONE);
    await runScheduled();
    expect(h.sent[0].html).toContain("Hi there,");
    expect(h.sent[0].html).not.toMatch(/null|undefined/);
  });

  it("a name can't inject markup into the email", async () => {
    notifyPhoneMoved({ ...OLD, fullName: '<a href="https://evil.example">x</a>' }, PHONE);
    await runScheduled();
    expect(h.sent[0].html).not.toContain("evil.example\">");
    expect(h.sent[0].html).toContain("&lt;a href=");
  });

  it("a failed send is logged without the address or number, and never thrown", async () => {
    h.resendError = { message: `bad recipient old@example.com ${PHONE}` };
    notifyPhoneMoved(OLD, PHONE);
    await expect(runScheduled()).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(/old@example|9876543210/);
  });

  it("never throws even if the email can't be scheduled — the number is already linked", () => {
    h.afterThrows = true;
    expect(() => notifyPhoneMoved(OLD, PHONE)).not.toThrow();
    expect(errorLog).toHaveBeenCalledTimes(1);
  });
});
