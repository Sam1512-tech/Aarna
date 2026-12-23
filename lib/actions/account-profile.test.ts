/** updateProfile (lib/actions/account.ts) — the real action; only the database is a fake. */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  customer: { id: "00000000-0000-4000-8000-000000000001" } as null | { id: string },
  writes: [] as Array<{ patch: Record<string, unknown>; where: unknown }>,
}));

vi.mock("@/lib/actions/auth", () => ({ getCurrentCustomer: async () => h.customer }));
vi.mock("@/lib/whatsapp/notify", () => ({ notifyWhatsApp: async () => undefined, firstNameFromAddress: () => "" }));
vi.mock("@/lib/db", async () => ({
  schema: await vi.importActual<typeof import("@/lib/db/schema")>("@/lib/db/schema"),
  db: {
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: async (where: unknown) => void h.writes.push({ patch, where }),
      }),
    }),
  },
}));

import { updateProfile } from "./account";

beforeEach(() => {
  h.customer = { id: "00000000-0000-4000-8000-000000000001" };
  h.writes = [];
});

describe("updateProfile", () => {
  it("an emptied phone box removes the number", async () => {
    await updateProfile({ fullName: "Asha Rao", phone: "" });
    expect(h.writes[0].patch).toEqual({ fullName: "Asha Rao", phone: null });
  });

  it("a phone that isn't sent is left alone", async () => {
    await updateProfile({ fullName: "Asha Rao" });
    expect(h.writes[0].patch).not.toHaveProperty("phone");
  });

  it("the phone is stored as 10 digits and the name trimmed, on this customer's row only", async () => {
    await updateProfile({ fullName: "  Asha Rao ", phone: "+91 98765 43210", whatsappOptIn: true });
    expect(h.writes[0].patch).toEqual({ fullName: "Asha Rao", phone: "9876543210", whatsappOptIn: true });
    const where = new PgDialect().sqlToQuery(h.writes[0].where as SQL);
    expect(where.sql).toBe('"customers"."id" = $1');
    expect(where.params).toEqual([h.customer!.id]);
  });

  it("a two-letter name is a name — Create account accepts it, so this must too", async () => {
    await updateProfile({ fullName: "Om" });
    expect(h.writes).toHaveLength(1);
  });

  it.each([
    ["a phone that isn't a mobile", { phone: "12345" }, /valid 10-digit Indian mobile/],
    ["a blank name", { fullName: "   " }, /full name/],
    ["a name longer than the column", { fullName: "a".repeat(161) }, /full name/],
  ])("refuses %s and saves nothing", async (_label, input, message) => {
    await expect(updateProfile(input)).rejects.toThrow(message);
    expect(h.writes).toHaveLength(0);
  });

  it("refuses when signed out", async () => {
    h.customer = null;
    await expect(updateProfile({ fullName: "Asha" })).rejects.toThrow(/please sign in/);
    expect(h.writes).toHaveLength(0);
  });
});
