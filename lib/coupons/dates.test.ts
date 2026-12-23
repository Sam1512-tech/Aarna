import { describe, expect, it } from "vitest";
import { istDay, istDayEnd, istDayStart } from "@/lib/ist";
import { couponEnd, couponStart } from "./dates";

describe("IST days", () => {
  it("turns a picked day into its first and last moment in IST", () => {
    expect(istDayStart("2026-12-31").toISOString()).toBe("2026-12-30T18:30:00.000Z");
    expect(istDayEnd("2026-12-31").toISOString()).toBe("2026-12-31T18:29:59.999Z");
  });

  it("reads both ends of a day back as that same day", () => {
    for (const day of ["2026-12-31", "2027-01-01", "2028-02-29"]) {
      expect(istDay(istDayStart(day))).toBe(day);
      expect(istDay(istDayEnd(day))).toBe(day);
    }
  });

  it("uses the Indian day, not the UTC one, either side of IST midnight", () => {
    expect(istDay(new Date("2026-12-22T18:29:59.999Z"))).toBe("2026-12-22");
    expect(istDay(new Date("2026-12-22T18:30:00.000Z"))).toBe("2026-12-23");
  });
});

describe("couponStart / couponEnd", () => {
  it("keeps a date saved under the new rule exactly as it is", () => {
    expect(couponStart(istDayStart("2026-12-20"))).toEqual(istDayStart("2026-12-20"));
    expect(couponEnd(istDayEnd("2026-12-31"))).toEqual(istDayEnd("2026-12-31"));
  });

  it("gives an older day-only value the whole Indian day", () => {
    const stored = new Date("2026-12-31T00:00:00.000Z");
    expect(couponStart(stored)?.toISOString()).toBe("2026-12-30T18:30:00.000Z");
    expect(couponEnd(stored)?.toISOString()).toBe("2026-12-31T18:29:59.999Z");
  });

  it("shows an older value and a new one as the same day in the form", () => {
    expect(istDay(new Date("2026-12-31T00:00:00.000Z"))).toBe("2026-12-31");
    expect(istDay(istDayEnd("2026-12-31"))).toBe("2026-12-31");
  });

  it("leaves a stored value with any other time alone", () => {
    const at = new Date("2026-12-31T00:00:00.001Z");
    expect(couponStart(at)).toEqual(at);
    expect(couponEnd(at)).toEqual(at);
  });

  it("accepts the ISO text a date becomes in JSON", () => {
    expect(couponEnd("2026-12-31T00:00:00.000Z")).toEqual(istDayEnd("2026-12-31"));
  });

  it("returns null when no date is set", () => {
    expect(couponStart(null)).toBeNull();
    expect(couponEnd(null)).toBeNull();
    expect(couponEnd(undefined)).toBeNull();
  });
});
