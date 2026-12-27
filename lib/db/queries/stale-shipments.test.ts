/** The daily email about orders that have been "shipped" for days. */
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  stale: [] as Array<{ orderNumber: string; awbNumber: string | null; fulfillmentStatus: string }>,
  emails: [] as Array<{ event: string; detail: string }>,
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
}));
vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("@/lib/security/alert-admin", () => ({
  alertAdminSuspiciousActivity: async (email: { event: string; detail: string }) => void h.emails.push(email),
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { alertStaleShipments } from "./orders";

const shipped = (orderNumber: string, awbNumber: string | null) => ({
  orderNumber,
  awbNumber,
  fulfillmentStatus: "shipped",
});

beforeEach(() => {
  h.emails = [];
  h.fake = createFakeDb(() => h.stale);
});

it("blames Delhivery's updates only for parcels Delhivery carries", async () => {
  h.stale = [
    shipped("N-1", "1234567890123"),
    shipped("N-2", "MANUAL:India Post · EK123"),
    shipped("N-3", "porter"),
    shipped("N-4", null),
    shipped("N-5", "PENDING"),
  ];
  expect((await alertStaleShipments()).staleCount).toBe(5);
  expect(h.emails).toHaveLength(1);
  expect(h.emails[0].event).toMatch(/^5 order\(s\)/);
  const [delhivery, byHand] = h.emails[0].detail.split("Without a Delhivery AWB");
  expect(delhivery.match(/N-\d/g)).toEqual(["N-1"]);
  expect(byHand).toContain("N-2 (India Post · EK123), N-3 (porter), N-4 (no number), N-5 (PENDING)");
  expect(byHand).toContain("set it to delivered");
});

it("doesn't mention the webhook when Delhivery carries none of them", async () => {
  h.stale = [shipped("N-2", "MANUAL:India Post · EK123")];
  await alertStaleShipments();
  expect(h.emails[0].detail).toMatch(/^Without a Delhivery AWB/);
  expect(h.emails[0].detail).not.toContain("webhook");
});

it("sends nothing when there are none", async () => {
  h.stale = [];
  expect(await alertStaleShipments()).toEqual({ staleCount: 0, orderNumbers: [] });
  expect(h.emails).toEqual([]);
});
