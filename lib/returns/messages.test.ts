import { describe, expect, it } from "vitest";
import {
  cleanTemplateVariable,
  exchangeShippedMessage,
  noteForCustomer,
  qcFailedOutcomeLine,
  receivedMessage,
  rejectionMessageText,
  rejectionReasonText,
  shippedViaText,
} from "./messages";
import { REJECT_REASONS } from "./reject-reasons";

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
    expect(qcFailedOutcomeLine("return", 249900, "2,499", "prepaid")).toBe(
      "A refund of ₹2,499 has been processed to your original payment method.",
    );
  });

  it("a return failing with no refund", () => {
    expect(qcFailedOutcomeLine("return", 0, "0", "prepaid")).toBe(
      "No refund could be issued for this item.",
    );
  });

  it("a COD return is told the money is coming by UPI, not that it already went back", () => {
    expect(qcFailedOutcomeLine("return", 125000, "1,250", "cod")).toBe(
      "A refund of ₹1,250 will be sent to you by UPI.",
    );
    expect(qcFailedOutcomeLine("return", 0, "0", "cod")).toBe(
      "No refund could be issued for this item.",
    );
  });
});

describe("why a request was turned down", () => {
  it("puts the reason in words, with the admin's note after it", () => {
    const label = REJECT_REASONS.find((r) => r.value === "window_expired")!.label;
    expect(rejectionReasonText("window_expired")).toBe(label);
    expect(rejectionMessageText("window_expired", null)).toBe(label);
    expect(rejectionMessageText("window_expired", "Raised on day 9")).toBe(
      `${label} — Raised on day 9`,
    );
  });

  it("uses only the note when the reason is 'other', and never shows a raw code", () => {
    expect(rejectionReasonText("other")).toBeNull();
    expect(rejectionReasonText("some_old_code")).toBeNull();
    expect(rejectionMessageText("other", "The tag was cut off")).toBe("The tag was cut off");
    expect(rejectionMessageText("some_old_code", null)).toBe("Not eligible for return");
  });

  it("makes a typed note safe for WhatsApp without cutting the longest one short", () => {
    expect(rejectionMessageText("other", "Tag cut off.\n\nPlease\twrite to us")).toBe(
      "Tag cut off. Please write to us",
    );
    expect(rejectionMessageText("other", "x".repeat(400))).toHaveLength(400);
  });
});

describe("noteForCustomer", () => {
  const note = "Refunded from the Razorpay dashboard";
  const resolvedAt = new Date("2026-12-28T06:00:00Z");

  it("shares the note only where it was written for the customer", () => {
    expect(noteForCustomer({ status: "rejected", qcOutcome: null, adminNote: note, resolvedAt })).toBe(note);
    expect(noteForCustomer({ status: "refunded", qcOutcome: "fail", adminNote: note, resolvedAt })).toBe(note);
    expect(noteForCustomer({ status: "refund_pending", qcOutcome: "fail", adminNote: note, resolvedAt })).toBe(note);
  });

  it("keeps every other note with the admin", () => {
    expect(noteForCustomer({ status: "refunded", qcOutcome: "pass", adminNote: note, resolvedAt })).toBeNull();
    expect(noteForCustomer({ status: "approved", qcOutcome: null, adminNote: note, resolvedAt })).toBeNull();
  });

  it("keeps older notes private too: they were written when no customer could read them", () => {
    const older = { adminNote: note, resolvedAt: new Date("2026-11-27T06:00:00Z") };
    expect(noteForCustomer({ status: "refunded", qcOutcome: "fail", ...older })).toBeNull();
    expect(noteForCustomer({ status: "rejected", qcOutcome: null, ...older })).toBeNull();
  });
});

describe("qcFailedOutcomeLine — exchanges are never framed around a refund", () => {
  it("an exchange failing with nothing refunded says only that the exchange can't go ahead", () => {
    const line = qcFailedOutcomeLine("exchange", 0, "0", "prepaid");
    expect(line).toBe("We're unable to go ahead with the exchange for this item.");
    expect(line.toLowerCase()).not.toContain("refund");
  });

  it("an exchange failing with a partial refund mentions money only because money is moving", () => {
    const line = qcFailedOutcomeLine("exchange", 125000, "1,250", "cod");
    expect(line).toBe(
      "We're unable to go ahead with the exchange for this item, so a refund of ₹1,250 is on its way to you.",
    );
  });

  it("does not claim the refund went to the original payment method (a COD exchange pays out by UPI)", () => {
    expect(qcFailedOutcomeLine("exchange", 125000, "1,250", "cod")).not.toContain(
      "original payment method",
    );
  });
});

describe("cleanTemplateVariable", () => {
  it("leaves a plain value alone", () => {
    expect(cleanTemplateVariable("Porter")).toBe("Porter");
  });

  it("collapses newlines, tabs and long runs of spaces — WhatsApp rejects them in a variable", () => {
    expect(cleanTemplateVariable("Porter\n\n  ref\t123     ok")).toBe("Porter ref 123 ok");
  });

  it("trims the ends", () => {
    expect(cleanTemplateVariable("   hand-delivered  ")).toBe("hand-delivered");
  });

  it("caps the length so one odd value can't stop the message sending", () => {
    const out = cleanTemplateVariable("x".repeat(500));
    expect(out.length).toBeLessThanOrEqual(120);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("shippedViaText", () => {
  it("a Delhivery shipment gives the tracking number", () => {
    expect(shippedViaText({ kind: "delhivery", awb: "55173410000044" })).toBe(
      "Delhivery · tracking number 55173410000044",
    );
  });

  it("a manual shipment gives the carrier alone when there's no reference", () => {
    expect(shippedViaText({ kind: "manual", carrier: "hand-delivered" })).toBe("hand-delivered");
    expect(shippedViaText({ kind: "manual", carrier: "Porter", reference: "   " })).toBe("Porter");
    expect(shippedViaText({ kind: "manual", carrier: "Porter", reference: null })).toBe("Porter");
  });

  it("a manual shipment adds the tracking reference when there is one", () => {
    expect(shippedViaText({ kind: "manual", carrier: "Porter", reference: "ORD-9921" })).toBe(
      "Porter · ORD-9921",
    );
  });

  it("never returns a value WhatsApp would reject", () => {
    const out = shippedViaText({ kind: "manual", carrier: "Porter\nExpress", reference: "a\tb" });
    expect(out).not.toMatch(/[\n\t]/);
    expect(out).not.toMatch(/ {2,}/);
  });
});

describe("exchangeShippedMessage", () => {
  it("is the exchange_shipped template with name, order number and the via line, in that order", () => {
    expect(
      exchangeShippedMessage({
        firstName: "Priya",
        orderNumber: "AARNA-000123",
        via: "Porter · ORD-9921",
      }),
    ).toEqual({
      templateKey: "exchange_shipped",
      bodyValues: ["Priya", "AARNA-000123", "Porter · ORD-9921"],
    });
  });
});
