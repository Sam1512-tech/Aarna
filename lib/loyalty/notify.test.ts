/**
 * Wiring test for the 4th-order alert: runs the REAL notifyIfFourthOrder with
 * the milestone lookup and the admin email replaced by recorders, so what's
 * asserted is exactly what would be sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  claimFourthOrderAlert: vi.fn(),
  finishFourthOrderAlert: vi.fn(async (_logId: number, _sent: boolean) => {}),
  emailAdmins: vi.fn(async (_m: unknown) => true),
}));

vi.mock("@/lib/db/queries/loyalty", () => ({
  claimFourthOrderAlert: h.claimFourthOrderAlert,
  finishFourthOrderAlert: h.finishFourthOrderAlert,
}));
vi.mock("@/lib/security/alert-admin", () => ({ emailAdmins: h.emailAdmins }));

import { notifyIfFourthOrder } from "./notify";

const milestone = {
  logId: 7,
  orderId: "o-4",
  orderNumber: "AARNA-001500",
  customerId: "c-1",
  customerName: "Priya Rao",
  email: "priya@example.com",
  phone: "+919800000000",
  total: 259800,
  paymentMethod: "prepaid" as const,
};

const OWNER = "owner@example.com";

beforeEach(() => {
  vi.stubEnv("FOURTH_ORDER_ALERT_EMAIL", OWNER);
  h.claimFourthOrderAlert.mockReset();
  h.emailAdmins.mockReset();
  h.emailAdmins.mockImplementation(async () => true);
  h.finishFourthOrderAlert.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("notifyIfFourthOrder", () => {
  it("sends nothing when the order is not a 4th order", async () => {
    h.claimFourthOrderAlert.mockResolvedValue(null);
    await notifyIfFourthOrder("o-3");
    expect(h.emailAdmins).not.toHaveBeenCalled();
  });

  it("emails the admins once for a 4th order, naming the customer and order", async () => {
    h.claimFourthOrderAlert.mockResolvedValue(milestone);
    await notifyIfFourthOrder("o-4");

    expect(h.emailAdmins).toHaveBeenCalledTimes(1);
    const msg = h.emailAdmins.mock.calls[0][0] as {
      subject: string;
      headline: string;
      lines: string[];
      link: { href: string };
    };
    expect(msg.subject).toContain("AARNA-001500");
    expect(msg.headline).toContain("Priya Rao");
    const body = msg.lines.join("\n");
    expect(body).toContain("priya@example.com");
    expect(body).toContain("₹2,598");
    expect(body).toContain("paid online");
    expect(body).toMatch(/Nothing has been issued/);
    expect(msg.link.href).toMatch(/\/studio\/customers\?filter=reached$/);
    expect(h.claimFourthOrderAlert).toHaveBeenCalledWith("o-4", OWNER);
    expect(h.finishFourthOrderAlert.mock.calls).toEqual([[7, true]]);
  });

  it("records an email that wasn't accepted, so the next order tries again", async () => {
    h.claimFourthOrderAlert.mockResolvedValue(milestone);
    h.emailAdmins.mockResolvedValue(false);
    await notifyIfFourthOrder("o-4");
    expect(h.finishFourthOrderAlert.mock.calls).toEqual([[7, false]]);
  });

  it("sends to the one configured owner address only — never to every admin, never to the customer", async () => {
    h.claimFourthOrderAlert.mockResolvedValue(milestone);
    await notifyIfFourthOrder("o-4");
    const msg = h.emailAdmins.mock.calls[0][0] as { to?: string[] };
    expect(msg.to).toEqual([OWNER]);
    expect(msg.to).not.toContain(milestone.email); // the customer's address is never a recipient
  });

  it("sends nothing (and does no lookup) when the owner address is not configured", async () => {
    vi.stubEnv("FOURTH_ORDER_ALERT_EMAIL", "");
    h.claimFourthOrderAlert.mockResolvedValue(milestone);
    await expect(notifyIfFourthOrder("o-4")).resolves.toBeUndefined();
    expect(h.emailAdmins).not.toHaveBeenCalled();
    expect(h.claimFourthOrderAlert).not.toHaveBeenCalled();
  });

  it("sends nothing when the configured value isn't an email address", async () => {
    vi.stubEnv("FOURTH_ORDER_ALERT_EMAIL", "not an email");
    h.claimFourthOrderAlert.mockResolvedValue(milestone);
    await notifyIfFourthOrder("o-4");
    expect(h.emailAdmins).not.toHaveBeenCalled();
  });

  it("trims stray spaces around the configured address", async () => {
    vi.stubEnv("FOURTH_ORDER_ALERT_EMAIL", `  ${OWNER}  `);
    h.claimFourthOrderAlert.mockResolvedValue(milestone);
    await notifyIfFourthOrder("o-4");
    expect((h.emailAdmins.mock.calls[0][0] as { to?: string[] }).to).toEqual([OWNER]);
  });

  it("describes a COD milestone as delivered, and falls back to the email when there is no name", async () => {
    h.claimFourthOrderAlert.mockResolvedValue({
      ...milestone,
      customerName: null,
      paymentMethod: "cod" as const,
    });
    await notifyIfFourthOrder("o-4");
    const msg = h.emailAdmins.mock.calls[0][0] as { headline: string; lines: string[] };
    expect(msg.headline).toContain("priya@example.com");
    expect(msg.lines.join("\n")).toContain("cash on delivery, now delivered");
  });

  it("never throws when the lookup fails, and sends nothing", async () => {
    h.claimFourthOrderAlert.mockRejectedValue(new Error("pooler hung"));
    await expect(notifyIfFourthOrder("o-4")).resolves.toBeUndefined();
    expect(h.emailAdmins).not.toHaveBeenCalled();
  });

  it("gives up on a hung lookup instead of stalling the caller, and sends nothing", async () => {
    vi.useFakeTimers();
    try {
      h.claimFourthOrderAlert.mockReturnValue(new Promise(() => {})); // never settles
      const done = notifyIfFourthOrder("o-4");
      await vi.advanceTimersByTimeAsync(8001);
      await expect(done).resolves.toBeUndefined();
      expect(h.emailAdmins).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't stall the caller when recording the sent email hangs", async () => {
    vi.useFakeTimers();
    try {
      h.claimFourthOrderAlert.mockResolvedValue(milestone);
      h.finishFourthOrderAlert.mockReturnValueOnce(new Promise(() => {})); // never settles
      let finished = false;
      void notifyIfFourthOrder("o-4").then(() => (finished = true));
      await vi.advanceTimersByTimeAsync(8001);
      expect(h.emailAdmins).toHaveBeenCalledTimes(1);
      expect(finished).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never throws when the email itself fails", async () => {
    h.claimFourthOrderAlert.mockResolvedValue(milestone);
    h.emailAdmins.mockRejectedValue(new Error("resend down"));
    await expect(notifyIfFourthOrder("o-4")).resolves.toBeUndefined();
  });
});
