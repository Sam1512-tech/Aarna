import { describe, expect, it } from "vitest";
import {
  COUNTED_PAYMENT_STATUSES,
  FOURTH_ORDER_PROGRAMME_START,
  FOURTH_ORDER_RANK,
  UNCOUNTED_FULFILLMENT_STATUSES,
  isFourthOrderMilestone,
  parseCustomerFilter,
} from "./fourth-order";

describe("the rule's constants (client decisions, Dec 20 2026)", () => {
  it("rewards only the 4th order", () => {
    expect(FOURTH_ORDER_RANK).toBe(4);
  });

  it("starts at midnight IST on 20 Dec 2026 (= 19 Dec 18:30 UTC)", () => {
    expect(FOURTH_ORDER_PROGRAMME_START.toISOString()).toBe("2026-12-19T18:30:00.000Z");
  });

  it("counts paid and partially refunded orders, never cancelled or returned ones", () => {
    expect([...COUNTED_PAYMENT_STATUSES]).toEqual(["paid", "partially_refunded"]);
    expect([...UNCOUNTED_FULFILLMENT_STATUSES]).toEqual(["cancelled", "returned"]);
  });

  it("does not count unpaid, failed, COD-not-yet-collected or fully refunded orders", () => {
    for (const s of ["pending", "failed", "cod_pending", "refunded"]) {
      expect((COUNTED_PAYMENT_STATUSES as readonly string[]).includes(s)).toBe(false);
    }
  });
});

describe("isFourthOrderMilestone", () => {
  const after = new Date("2026-12-21T05:00:00Z");

  it("is true only for rank 4 on/after the start", () => {
    expect(isFourthOrderMilestone(4, after)).toBe(true);
  });

  it("is false for every other rank (only the 4th, not the 3rd, 5th or 8th)", () => {
    for (const rank of [1, 2, 3, 5, 6, 8, 12]) {
      expect(isFourthOrderMilestone(rank, after), `rank ${rank}`).toBe(false);
    }
  });

  it("is false for a 4th order that started counting before the start (customers already past 4)", () => {
    expect(isFourthOrderMilestone(4, new Date("2026-12-19T18:29:59.999Z"))).toBe(false);
    expect(isFourthOrderMilestone(4, new Date("2026-11-02T10:00:00Z"))).toBe(false);
  });

  it("includes the very first instant of the start", () => {
    expect(isFourthOrderMilestone(4, FOURTH_ORDER_PROGRAMME_START)).toBe(true);
  });

  it("accepts the ISO string a driver may hand back, and rejects junk", () => {
    expect(isFourthOrderMilestone(4, "2026-12-21T05:00:00Z")).toBe(true);
    expect(isFourthOrderMilestone(4, "not a date")).toBe(false);
    expect(isFourthOrderMilestone(4, null)).toBe(false);
    expect(isFourthOrderMilestone(4, undefined)).toBe(false);
  });
});

describe("parseCustomerFilter", () => {
  it("keeps the three known values", () => {
    expect(parseCustomerFilter("one-away")).toBe("one-away");
    expect(parseCustomerFilter("reached")).toBe("reached");
    expect(parseCustomerFilter("ordered")).toBe("ordered");
  });

  it("falls back to 'ordered' for anything else, never trusting the URL", () => {
    expect(parseCustomerFilter(undefined)).toBe("ordered");
    expect(parseCustomerFilter("")).toBe("ordered");
    expect(parseCustomerFilter("reached; drop table customers")).toBe("ordered");
  });
});
