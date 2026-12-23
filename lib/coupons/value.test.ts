import { describe, expect, it } from "vitest";
import { PERCENT_ERROR, parseCouponValue } from "./value";

describe("parseCouponValue", () => {
  it("reads a whole percent from 1 to 100", () => {
    expect(parseCouponValue("percent", "1")).toEqual({ value: 1 });
    expect(parseCouponValue("percent", " 10 ")).toEqual({ value: 10 });
    expect(parseCouponValue("percent", "100")).toEqual({ value: 100 });
  });

  it.each(["12.5", "0", "101", "10%", "-5", "1e1", "abc"])(
    "refuses %j as a percent instead of rounding it",
    (text) => {
      expect(parseCouponValue("percent", text)).toEqual({ value: null, error: PERCENT_ERROR });
    },
  );

  it("reads a flat amount as paise", () => {
    expect(parseCouponValue("flat", "1,200.50")).toEqual({ value: 120050 });
  });

  it("refuses a flat amount that is zero or not a plain number", () => {
    expect(parseCouponValue("flat", "0").value).toBeNull();
    expect(parseCouponValue("flat", "0").error).toBeTruthy();
    expect(parseCouponValue("flat", "200 off").value).toBeNull();
    expect(parseCouponValue("flat", "200 off").error).toBeTruthy();
  });

  it("shows no error for an empty box", () => {
    expect(parseCouponValue("percent", "")).toEqual({ value: null });
    expect(parseCouponValue("flat", "  ")).toEqual({ value: null });
  });
});
