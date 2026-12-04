import { describe, expect, it } from "vitest";
import { qcFailedOutcomeLine, receivedMessage } from "./messages";

describe("receivedMessage", () => {
  const vars = { firstName: "Priya", orderNumber: "AARNA-000123", refundText: "4,999" };

  it("a return gets return_received with the refund amount, unchanged", () => {
    expect(receivedMessage("return", vars)).toEqual({
      templateKey: "return_received",
      bodyValues: ["Priya", "AARNA-000123", "4,999"],
    });
  });

  it("an exchange gets exchange_received with just a name and an order number", () => {
    expect(receivedMessage("exchange", vars)).toEqual({
      templateKey: "exchange_received",
      bodyValues: ["Priya", "AARNA-000123"],
    });
  });

  it("an exchange message never carries a refund amount or the refund template", () => {
    const msg = receivedMessage("exchange", vars);
    expect(msg.templateKey).not.toBe("return_received");
    expect(msg.bodyValues).not.toContain("4,999");
    expect(msg.bodyValues).toHaveLength(2);
  });
});

describe("qcFailedOutcomeLine — returns keep their exact existing wording", () => {
  it("a return failing with a refund", () => {
    expect(qcFailedOutcomeLine("return", 249900, "2,499")).toBe(
      "A refund of ₹2,499 has been processed to your original payment method.",
    );
  });

  it("a return failing with no refund", () => {
    expect(qcFailedOutcomeLine("return", 0, "0")).toBe(
      "No refund could be issued for this item.",
    );
  });
});

describe("qcFailedOutcomeLine — exchanges are never framed around a refund", () => {
  it("an exchange failing with nothing refunded says only that the exchange can't go ahead", () => {
    const line = qcFailedOutcomeLine("exchange", 0, "0");
    expect(line).toBe("We're unable to go ahead with the exchange for this item.");
    expect(line.toLowerCase()).not.toContain("refund");
  });

  it("an exchange failing with a partial refund mentions money only because money is moving", () => {
    const line = qcFailedOutcomeLine("exchange", 125000, "1,250");
    expect(line).toBe(
      "We're unable to go ahead with the exchange for this item, so a refund of ₹1,250 is on its way to you.",
    );
  });

  it("does not claim the refund went to the original payment method (a COD exchange pays out by UPI)", () => {
    expect(qcFailedOutcomeLine("exchange", 125000, "1,250")).not.toContain(
      "original payment method",
    );
  });
});
