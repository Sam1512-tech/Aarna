/** Using up an SMS code and saving the number it proved: both, or neither. */
import { beforeEach, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const h = vi.hoisted(() => ({
  codeStillGood: true,
  saveFails: false,
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
}));
vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { redeemCodeAndSavePhone } from "./phone-login";

const isSave = (q: FakeQuery) => q.where.includes("INSERT INTO customer_verified_phones");
const redeem = () => redeemCodeAndSavePhone("code-1", "c1c1c1c1-0000-4000-8000-000000000001", "9876543210");

beforeEach(() => {
  h.codeStillGood = true;
  h.saveFails = false;
  h.fake = createFakeDb((q) => {
    if (isSave(q) && h.saveFails) throw new Error("connection dropped");
    if (q.where.includes("consumed_at")) return h.codeStillGood ? [{ id: "code-1" }] : [];
    if (q.where.includes("DELETE FROM customer_verified_phones")) {
      return [{ email: "old@example.com", full_name: "Old Owner" }];
    }
    return [];
  });
});

it("saves the number and says who it was taken from", async () => {
  expect(await redeem()).toEqual({ previous: { email: "old@example.com", fullName: "Old Owner" } });
  expect(new Set(h.fake.queries.map((q) => q.tx))).toEqual(new Set([0]));
});

it("a code that was already used changes nobody's number", async () => {
  h.codeStillGood = false;
  expect(await redeem()).toBe("used");
  expect(h.fake.queries.some((q) => q.where.includes("customer_verified_phones"))).toBe(false);
});

it("if the save fails, the code isn't used up either", async () => {
  h.saveFails = true;
  await expect(redeem()).rejects.toThrow("connection dropped");
  expect(h.fake.transactions).toEqual(["rolled back"]);
});
