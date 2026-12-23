import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", async () => (await import("@/lib/test/fake-db")).fakeDbModule());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/actions/auth", () => ({ requireAdmin: vi.fn(async () => ({ id: "admin-1" })) }));
vi.mock("@/lib/audit/log-admin-action", () => ({ logAdminAction: vi.fn() }));

import { istDayEnd, istDayStart } from "@/lib/ist";
import { fakeDb } from "@/lib/test/fake-db";
import { createCoupon, updateCoupon } from "./coupons";

const row = {
  id: "c-1",
  code: "WELCOME10",
  type: "percent" as const,
  value: 10,
  minOrderAmount: 0,
  usageLimit: null,
  usedCount: 0,
  perCustomerLimit: 1,
  startsAt: null as Date | null,
  expiresAt: null as Date | null,
  isActive: true,
};

beforeEach(() => {
  fakeDb.reset();
  // 23 Dec 2026, 10:00 in India
  vi.useFakeTimers({ now: new Date("2026-12-23T04:30:00.000Z") });
});
afterEach(() => vi.useRealTimers());

describe("createCoupon", () => {
  const create = (over: object) =>
    createCoupon({ code: "DIWALI", type: "percent", value: 10, ...over });

  it("accepts a one-day coupon for today", async () => {
    fakeDb.reply("insert coupons", [row]);
    const startsAt = istDayStart("2026-12-23");
    const expiresAt = istDayEnd("2026-12-23");
    await create({ startsAt, expiresAt });
    expect(fakeDb.ran("insert coupons")[0].data).toMatchObject({ startsAt, expiresAt });
  });

  it("refuses dates in the past and an expiry before the start", async () => {
    await expect(create({ expiresAt: istDayEnd("2026-12-22") })).rejects.toThrow(/in the past/);
    await expect(create({ startsAt: istDayStart("2026-12-22") })).rejects.toThrow(/in the past/);
    await expect(
      create({ startsAt: istDayStart("2026-12-26"), expiresAt: istDayEnd("2026-12-25") }),
    ).rejects.toThrow(/on or after the start date/);
    expect(fakeDb.ran("insert coupons")).toHaveLength(0);
  });

  it("refuses 12.5 percent instead of rounding it", async () => {
    await expect(create({ value: 12.5 })).rejects.toThrow(/whole number/);
  });
});

describe("updateCoupon", () => {
  it("saves a running coupon whose start was stored the old way", async () => {
    fakeDb.reply("select coupons", [{ ...row, startsAt: new Date("2026-09-01T00:00:00.000Z") }]);
    fakeDb.reply("update coupons", [row]);
    await updateCoupon("c-1", { startsAt: istDayStart("2026-09-01"), value: 15 });
    expect(fakeDb.ran("update coupons")).toHaveLength(1);
  });

  it("still refuses moving the start to another past day", async () => {
    fakeDb.reply("select coupons", [{ ...row, startsAt: new Date("2026-09-01T00:00:00.000Z") }]);
    await expect(
      updateCoupon("c-1", { startsAt: istDayStart("2026-09-02") }),
    ).rejects.toThrow(/in the past/);
  });

  it("refuses a new code once the coupon has been used", async () => {
    fakeDb.reply("select coupons", [{ ...row, usedCount: 3 }]);
    await expect(updateCoupon("c-1", { code: "WELCOME15" })).rejects.toThrow(/code can't change/);
    expect(fakeDb.ran("update coupons")).toHaveLength(0);
  });

  it("refuses a new code when an unpaid order already carries the old one", async () => {
    fakeDb.reply("select coupons", [row]);
    fakeDb.reply("select orders", [{ id: "o-1" }]);
    await expect(updateCoupon("c-1", { code: "WELCOME15" })).rejects.toThrow(/code can't change/);
    expect(fakeDb.ran("select orders")[0].params).toEqual(["WELCOME10"]);
  });

  it("renames a coupon nobody has used, and saves a used one with its code unchanged", async () => {
    fakeDb.reply("select coupons", [row]);
    fakeDb.reply("update coupons", [row]);
    await updateCoupon("c-1", { code: "welcome15" });
    expect(fakeDb.ran("update coupons")[0].data).toEqual({ code: "WELCOME15" });

    fakeDb.reply("select coupons", [{ ...row, usedCount: 3 }]);
    fakeDb.reply("update coupons", [row]);
    await updateCoupon("c-1", { code: "WELCOME10", isActive: false });
    expect(fakeDb.ran("update coupons")).toHaveLength(2);
  });
});
