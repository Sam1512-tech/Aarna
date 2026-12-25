/**
 * The email about a parcel Delhivery has lost. Runs the real check, and the real
 * reading of Delhivery's answer; the rows, the message log and Delhivery's side
 * are made up, the last in the shape it answered on Dec 25, 2026.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

interface Email {
  subject: string;
  headline: string;
  lines: string[];
  link: { href: string };
}

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
  orders: [] as Record<string, unknown>[],
  returns: [] as Record<string, unknown>[],
  log: [] as { id: number; awb: string; status: string; minutesAgo: number }[],
  logFails: false,
  lost: {} as Record<string, string | undefined>,
  /** Any other status, as Delhivery sends it. */
  statuses: {} as Record<string, object>,
  /** An answer without parcels, for a reason other than not knowing them. */
  refuses: false,
  asked: [] as string[][],
  delhiveryFails: (_awbs: string[]): boolean => false,
  emails: [] as Email[],
  emailWorks: true,
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("@/lib/security/alert-admin", () => ({
  emailAdmins: async (email: Email) => {
    h.emails.push(email);
    return h.emailWorks;
  },
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { reportLostParcels } from "./lost-parcels";

function answer(q: FakeQuery) {
  if (q.op === "select" && q.table === "orders") return h.orders;
  if (q.op === "select" && q.table === "returns") return h.returns;
  if (q.table !== "message_log") return [];
  if (q.op === "select") {
    // Only what the query really asks for: sent, or tried within the hour.
    const awb = /'awb' = '(\d+)'/.exec(q.where)?.[1];
    const sentCounts = q.where.includes(`"message_log"."status" = 'sent'`);
    const recentCounts = q.where.includes(`"message_log"."created_at" > now() - interval '1 hour'`);
    return h.log.filter(
      (l) => l.awb === awb && ((sentCounts && l.status === "sent") || (recentCounts && l.minutesAgo < 60)),
    );
  }
  if (q.op === "insert") {
    if (h.logFails) throw new Error("connection terminated");
    const row = q.values as { payload: { awb: string } };
    h.log.push({ id: h.log.length + 1, awb: row.payload.awb, status: "queued", minutesAgo: 0 });
    return [{ id: h.log.length }];
  }
  const id = Number(/"message_log"\."id" = (\d+)/.exec(q.where)![1]);
  h.log.find((l) => l.id === id)!.status = q.set!.status as string;
  return [];
}

const LATER = "2026-12-28T10:00:00.000";
const order = (awb: string | null, status = "shipped", n = 1) => ({
  awb, status, orderId: `o${n}`, orderNumber: `AARNA-${n}`,
});
const request = (over: Record<string, unknown>) => ({
  outboundAwb: null, pickupAwb: null, orderId: "o1", orderNumber: "AARNA-1", ...over,
});

beforeEach(() => {
  h.fake = createFakeDb(answer);
  Object.assign(h, {
    orders: [], returns: [], log: [], logFails: false, lost: {}, statuses: {}, refuses: false, asked: [], emails: [], emailWorks: true,
    delhiveryFails: () => false,
  });
  vi.stubEnv("DELHIVERY_API_TOKEN", "test-token");
  vi.stubEnv("DELHIVERY_API_BASE_URL", "https://delhivery.test");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://shop.test/");
  vi.stubGlobal("fetch", async (url: string) => {
    const awbs = new URL(url).searchParams.get("waybill")!.split(",");
    h.asked.push(awbs);
    if (h.delhiveryFails(awbs)) return new Response("busy", { status: 503 });
    if (h.refuses) return new Response(JSON.stringify({ Success: false, Error: "Too many requests" }));
    // "999…" is one it no longer knows, which it leaves out.
    const known = awbs.filter((awb) => !awb.startsWith("999"));
    if (known.length === 0) {
      return new Response(JSON.stringify({ Success: false, Error: "Data does not exists for provided Waybill(s)" }));
    }
    return new Response(
      JSON.stringify({
        ShipmentData: known.map((AWB) => ({
          Shipment: {
            AWB,
            Status:
              AWB in h.lost
                ? { Status: "LOST", StatusType: "LT", StatusDateTime: h.lost[AWB] }
                : (h.statuses[AWB] ?? { Status: "Delivered", StatusType: "DL", StatusDateTime: LATER }),
          },
        })),
      }),
    );
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("a parcel Delhivery has lost", () => {
  it("is reported once, with the order, its number and what the site says", async () => {
    h.orders = [order("111", "out_for_delivery"), order("222", "delivered", 2)];
    h.lost = { "111": LATER };
    expect(await reportLostParcels()).toEqual({ checked: 2, reported: 1, errors: 0 });
    expect(await reportLostParcels()).toEqual({ checked: 2, reported: 0, errors: 0 });

    expect(h.emails).toHaveLength(1);
    const [email] = h.emails;
    expect(email.headline).toBe("Delhivery says it has lost the parcel for order AARNA-1");
    expect(email.lines.join(" ")).toContain('111. The site shows it as "out for delivery"');
    expect(email.lines.join(" ")).toContain("ask the customer first");
    expect(email.link.href).toBe("https://shop.test/studio/orders/AARNA-1");
    expect(h.log).toMatchObject([{ awb: "111", status: "sent" }]);
  });

  it("is reported when that comes after it was delivered", async () => {
    h.orders = [order("111", "delivered")];
    h.lost = { "111": LATER };
    expect((await reportLostParcels()).reported).toBe(1);
    // The order's status mustn't narrow down which parcels are asked about.
    const asked = h.fake.queries.find((q) => q.table === "orders")!;
    expect(asked.where).not.toContain("fulfillment_status");
    expect(asked.where).toContain("interval '60 days'");
  });

  it("changes nothing on the order or the return", async () => {
    h.orders = [order("111")];
    h.returns = [request({ status: "exchange_shipped", outboundAwb: "222" })];
    h.lost = { "111": LATER, "222": LATER };
    await reportLostParcels();
    const written = h.fake.queries.filter((q) => q.op !== "select").map((q) => q.table);
    expect(new Set(written)).toEqual(new Set(["message_log"]));
  });

  it("isn't reported if it was lost before this check existed", async () => {
    h.orders = [order("111"), order("222", "shipped", 2), order("333", "shipped", 3)];
    h.lost = { "111": "2026-12-11T17:41:16.601", "222": "2026-12-25T00:00:01.000", "333": undefined };
    await reportLostParcels();
    expect(h.log.map((l) => l.awb)).toEqual(["222", "333"]);
  });

  it.each([
    ["the code alone", { Status: "Closed", StatusType: "LT" }, 1],
    ["the word alone", { Status: "Shipment Lost", StatusType: "UD" }, 1],
    ["neither", { Status: "Pending", StatusType: "UD" }, 0],
  ])("is recognised by %s", async (_name, status, reported) => {
    h.orders = [order("111")];
    h.statuses = { "111": status };
    expect((await reportLostParcels()).reported).toBe(reported);
  });

  it.each([
    ["on its way back undelivered", { orders: [order("111", "returned")] }, /undelivered parcel for order AARNA-1/, /don't add it to stock/, "/studio/orders/AARNA-1"],
    ["a replacement", { returns: [request({ status: "exchange_shipped", outboundAwb: "111" })] }, /replacement for order AARNA-1/, /ask the customer first/, "/studio/returns"],
    ["a piece being sent back", { returns: [request({ status: "picked", pickupAwb: "111" })] }, /piece a customer is sending back from order AARNA-1/, /don't set the request to received or press Pass/, "/studio/returns"],
  ])("says so when it's %s", async (_name, rows, headline, todo, link) => {
    Object.assign(h, rows);
    h.lost = { "111": LATER };
    expect((await reportLostParcels()).reported).toBe(1);
    expect(h.emails[0].headline).toMatch(headline);
    expect(h.emails[0].lines.join(" ")).toMatch(todo);
    expect(h.emails[0].link.href).toContain(link);
  });
});

describe("which parcels it asks about", () => {
  it("only real waybills, and not a returned piece that's already here", async () => {
    h.orders = [order("MANUAL:Porter"), order("PENDING"), order("porter"), order(null), order("111")];
    h.returns = [
      request({ status: "exchange_delivered", outboundAwb: "222", pickupAwb: "333" }),
      request({ status: "approved", pickupAwb: "444" }),
      request({ status: "exchange_shipped", outboundAwb: "MANUAL:Porter" }),
    ];
    await reportLostParcels();
    expect(h.asked).toEqual([["111", "222", "444"]]);
  });

  it("only recent returns, like the orders", async () => {
    await reportLostParcels();
    expect(h.fake.queries.find((q) => q.table === "returns")!.where).toContain("interval '60 days'");
  });

  it("asks nothing when there are none", async () => {
    expect(await reportLostParcels()).toEqual({ checked: 0, reported: 0, errors: 0 });
    expect(h.asked).toEqual([]);
  });

  it("50 at a time, and one failed request doesn't hide the others", async () => {
    h.orders = Array.from({ length: 120 }, (_, i) => order(String(1000 + i), "shipped", i));
    h.lost = { "1000": LATER, "1119": LATER };
    h.delhiveryFails = (awbs) => awbs.includes("1000");
    expect(await reportLostParcels()).toEqual({ checked: 120, reported: 1, errors: 1 });
    expect(h.asked.map((a) => a.length)).toEqual([50, 50, 20]);
    expect(h.log.map((l) => l.awb)).toEqual(["1119"]);
  });

  it("doesn't take a refused request for nothing being lost", async () => {
    h.orders = [order("111")];
    h.refuses = true;
    expect(await reportLostParcels()).toEqual({ checked: 1, reported: 0, errors: 1 });
  });

  it("is fine with parcels Delhivery doesn't know any more", async () => {
    h.orders = [order("9991")];
    expect(await reportLostParcels()).toEqual({ checked: 1, reported: 0, errors: 0 });
  });
});

describe("when the email doesn't go out", () => {
  beforeEach(() => {
    h.orders = [order("111")];
    h.lost = { "111": LATER };
  });

  it("is tried again after an hour, not every 5 minutes", async () => {
    h.emailWorks = false;
    expect((await reportLostParcels()).reported).toBe(0);
    expect(h.log).toMatchObject([{ status: "failed" }]);
    h.emailWorks = true;
    expect((await reportLostParcels()).reported).toBe(0);
    h.log[0].minutesAgo = 61;
    expect((await reportLostParcels()).reported).toBe(1);
    expect(h.emails).toHaveLength(2);
    h.log.forEach((l) => (l.minutesAgo = 600));
    expect((await reportLostParcels()).reported).toBe(0);
  });

  it("sends nothing it can't write down, or it would go out every time", async () => {
    h.logFails = true;
    expect(await reportLostParcels()).toEqual({ checked: 1, reported: 0, errors: 1 });
    expect(h.emails).toEqual([]);
  });
});
