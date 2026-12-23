/** Who gets a WhatsApp: the real rule and the real notifier; the database and Interakt are fakes. */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  /** The customer's current setting; null = the order has no customer row. */
  current: true as boolean | null,
  readFails: null as null | "error" | "hang",
  sent: [] as string[],
  updates: [] as Array<{ patch: Record<string, unknown>; where: unknown }>,
}));

vi.mock("@/lib/db", async () => ({
  schema: await vi.importActual<typeof import("@/lib/db/schema")>("@/lib/db/schema"),
  db: {
    select: () => {
      const q = {
        from: () => q,
        innerJoin: () => q,
        where: () => q,
        limit: () => q,
        execute: () => {
          if (h.readFails === "error") return Promise.reject(new Error("statement timeout"));
          if (h.readFails === "hang") return new Promise(() => {});
          return Promise.resolve(h.current === null ? [] : [{ optIn: h.current }]);
        },
      };
      return q;
    },
    insert: () => ({ values: async () => undefined }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: async (where: unknown) => void h.updates.push({ patch, where }),
      }),
    }),
  },
}));
vi.mock("@/lib/whatsapp", () => ({
  sendTemplate: async (m: { templateKey: string }) => {
    h.sent.push(m.templateKey);
    return { ok: true };
  },
}));

import { db, schema } from "@/lib/db";
import { notifyWhatsApp } from "@/lib/whatsapp/notify";
import { saveWhatsAppChoice } from "./whatsapp-preference";

const ORDER = "00000000-0000-4000-8000-0000000000aa";
const CUSTOMER = "00000000-0000-4000-8000-000000000001";
const notify = (tickedAtCheckout: boolean) =>
  notifyWhatsApp({ orderId: ORDER, phone: "9876543210", whatsappOptIn: tickedAtCheckout, templateKey: "delivered", bodyValues: [] });

let errorLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  h.current = true;
  h.readFails = null;
  h.sent = [];
  h.updates = [];
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  errorLog.mockRestore();
});

describe("notifyWhatsApp follows the customer's current setting", () => {
  it("switched off after ordering → no more messages about that order", async () => {
    h.current = false;
    await notify(true);
    expect(h.sent).toEqual([]);
  });

  it("switched back on after ordering without it → messages start", async () => {
    await notify(false);
    expect(h.sent).toEqual(["delivered"]);
  });

  it.each([[true, 1], [false, 0]])("setting can't be read → what was ticked at checkout decides (%s)", async (ticked, count) => {
    h.readFails = "error";
    await notify(ticked);
    expect(h.sent).toHaveLength(count);
  });

  it("a hung database read can't hold the message up for ever", async () => {
    vi.useFakeTimers();
    h.readFails = "hang";
    const done = notify(true);
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(h.sent).toEqual(["delivered"]);
  });

  it("an order with no customer row falls back to its own tick box", async () => {
    h.current = null;
    await notify(false);
    expect(h.sent).toEqual([]);
  });
});

it("a new customer starts with WhatsApp updates on", () => {
  expect(schema.customers.whatsappOptIn.default).toBe(true);
});

describe("saveWhatsAppChoice", () => {
  it("changes only this customer's row, and only when the choice is different", async () => {
    await saveWhatsAppChoice(db, CUSTOMER, false);
    expect(h.updates[0].patch).toEqual({ whatsappOptIn: false });
    const where = new PgDialect().sqlToQuery(h.updates[0].where as SQL);
    expect(where.sql).toBe('("customers"."id" = $1 and "customers"."whatsapp_opt_in" <> $2)');
    expect(where.params).toEqual([CUSTOMER, false]);
  });
});
