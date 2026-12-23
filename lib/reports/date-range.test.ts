import { describe, expect, it } from "vitest";
import {
  MAX_REPORT_RANGE_MS,
  assertReportRangeWithinCap,
  resolveReportDateRange,
} from "./date-range";

describe("assertReportRangeWithinCap", () => {
  it("allows a range exactly at the cap", () => {
    const from = new Date("2024-01-01T00:00:00.000Z");
    const to = new Date(from.getTime() + MAX_REPORT_RANGE_MS);
    expect(() => assertReportRangeWithinCap(from, to)).not.toThrow();
  });

  it("rejects a range one millisecond over the cap", () => {
    const from = new Date("2024-01-01T00:00:00.000Z");
    const to = new Date(from.getTime() + MAX_REPORT_RANGE_MS + 1);
    expect(() => assertReportRangeWithinCap(from, to)).toThrow(
      /narrow it to 2 years or less/,
    );
  });

  it("allows a typical financial-year-sized range", () => {
    const from = new Date("2025-04-01T00:00:00.000Z");
    const to = new Date("2026-04-01T00:00:00.000Z");
    expect(() => assertReportRangeWithinCap(from, to)).not.toThrow();
  });

  it("allows a same-day range", () => {
    const from = new Date("2026-07-23T00:00:00.000Z");
    const to = new Date("2026-07-24T00:00:00.000Z");
    expect(() => assertReportRangeWithinCap(from, to)).not.toThrow();
  });

  it("every preset resolveReportDateRange offers stays comfortably within the cap", () => {
    const now = new Date("2026-07-23T12:00:00.000Z");
    for (const preset of [
      "this_month",
      "last_month",
      "this_quarter",
      "this_financial_year",
    ] as const) {
      const range = resolveReportDateRange(preset, undefined, undefined, now);
      expect(() => assertReportRangeWithinCap(range.from, range.to)).not.toThrow();
    }
  });
});

describe("this_quarter", () => {
  const quarterOn = (iso: string) => {
    const { from, to, label } = resolveReportDateRange(
      "this_quarter",
      undefined,
      undefined,
      new Date(iso),
    );
    return [from.toISOString(), to.toISOString(), label];
  };
  // Midnight IST is 18:30 UTC the day before.
  const janToMar = [
    "2026-12-31T18:30:00.000Z",
    "2027-03-31T18:30:00.000Z",
    "January 2027 – March 2027",
  ];

  it("is January to March of the same year in January, February and March", () => {
    expect(quarterOn("2027-01-15T06:00:00.000Z")).toEqual(janToMar);
    expect(quarterOn("2027-02-10T06:00:00.000Z")).toEqual(janToMar);
    expect(quarterOn("2027-03-31T18:29:59.999Z")).toEqual(janToMar);
  });

  it("moves to the new quarter at midnight in India", () => {
    expect(quarterOn("2026-12-31T18:29:59.999Z")[2]).toBe("October 2026 – December 2026");
    expect(quarterOn("2026-12-31T18:30:00.000Z")).toEqual(janToMar);
  });

  it("gives the other three quarters", () => {
    expect(quarterOn("2026-05-10T06:00:00.000Z")[2]).toBe("April 2026 – June 2026");
    expect(quarterOn("2026-09-30T06:00:00.000Z")[2]).toBe("July 2026 – September 2026");
    expect(quarterOn("2026-12-23T06:00:00.000Z")[2]).toBe("October 2026 – December 2026");
  });
});
