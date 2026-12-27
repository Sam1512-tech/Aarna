import { describe, expect, it } from "vitest";
import type { PostalLookup } from "./india-postal";
import { CHECKING_PINCODE, pincodeMessage, pincodeStatus } from "./pincode-status";

const found: PostalLookup = {
  status: "found",
  record: { district: "Leh", state: "Jammu & Kashmir" },
};
const delivers = { serviceable: true, codServiceable: true, etaDays: "5" };
const doesNot = { serviceable: false, codServiceable: false };

describe("which pincodes an order is taken for", () => {
  it.each([
    ["Delhivery delivers there", found, delivers, false],
    ["Delhivery doesn't", found, doesNot, false],
    ["India Post can't be reached", { status: "unknown" }, delivers, false],
    ["India Post can't be reached and Delhivery doesn't deliver", { status: "unknown" }, doesNot, false],
    ["there's no such pincode", { status: "not_found" }, doesNot, true],
    ["there's no such pincode, whatever Delhivery says", { status: "not_found" }, delivers, true],
  ] as const)("%s", (_name, postal, delhivery, notFound) => {
    expect(pincodeStatus(postal, delhivery).notFound).toBe(notFound);
  });
});

describe("Cash on Delivery", () => {
  it.each([
    ["where Delhivery collects cash", delivers, true],
    ["not where it only takes paid parcels", { ...delivers, codServiceable: false }, false],
    ["not where another courier has to deliver", { serviceable: false, codServiceable: true }, false],
  ])("%s", (_name, delhivery, cod) => {
    expect(pincodeStatus(found, delhivery).codServiceable).toBe(cod);
  });

  it("not for a pincode that doesn't exist, or before we know", () => {
    expect(pincodeStatus({ status: "not_found" }, delivers).codServiceable).toBe(false);
    expect(CHECKING_PINCODE.codServiceable).toBe(false);
  });
});

describe("what the customer reads", () => {
  it.each([
    ["delivered by Delhivery", found, delivers, "✓ Verified · Leh, Jammu & Kashmir · Delivery in 5 days"],
    [
      "sent another way: deliverable, with no number of days",
      found,
      // An estimate that slipped in anyway is Delhivery's.
      { ...doesNot, etaDays: "5" },
      "✓ Verified · Leh, Jammu & Kashmir · Deliverable",
    ],
    ["only Delhivery knows it", { status: "unknown" }, delivers, "✓ Verified · Delivery in 5 days"],
    [
      "nobody could confirm it",
      { status: "unknown" },
      doesNot,
      "We couldn't check this pincode, so please make sure it's right",
    ],
    ["it doesn't exist", { status: "not_found" }, doesNot, "This pincode isn't in the postal database"],
  ] as const)("%s", (_name, postal, delhivery, text) => {
    expect(pincodeMessage(pincodeStatus(postal, delhivery))).toBe(text);
  });

  it("only calls a pincode verified when somebody confirmed it", () => {
    expect(pincodeStatus({ status: "unknown" }, doesNot).verified).toBe(false);
    expect(pincodeStatus({ status: "not_found" }, delivers).verified).toBe(false);
    expect(pincodeMessage(CHECKING_PINCODE)).toBe("Verifying address…");
  });
});
