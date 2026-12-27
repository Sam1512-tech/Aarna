import { describe, expect, it } from "vitest";
import { isManualShipmentRef } from "@/lib/returns/manual-shipment";
import {
  AWB_MAX_LENGTH,
  isDelhiveryWaybill,
  manualShipmentProblem,
  manualShipmentReference,
  whyNoNewShipment,
  whyNotAttachable,
} from "./shipping-rules";

const READY = {
  paymentMethod: "prepaid",
  paymentStatus: "paid",
  fulfillmentStatus: "processing" as const,
  awbNumber: null,
};

describe("whyNoNewShipment", () => {
  it.each([
    ["paid online", READY],
    ["Cash on Delivery, not collected yet", { ...READY, paymentMethod: "cod", paymentStatus: "cod_pending" }],
    ["paid but still at pending", { ...READY, fulfillmentStatus: "pending" as const }],
  ])("lets an order ship that is %s", (_name, order) => {
    expect(whyNoNewShipment(order)).toBeNull();
  });

  it("says what is in the way", () => {
    expect(whyNoNewShipment({ ...READY, paymentStatus: "pending" })).toBe("Order is not paid yet");
    expect(whyNoNewShipment({ ...READY, fulfillmentStatus: "out_for_delivery" })).toBe("Order is out for delivery");
    expect(whyNoNewShipment({ ...READY, awbNumber: "WB1" })).toBe("Already has AWB WB1");
    expect(whyNoNewShipment({ ...READY, awbNumber: "MANUAL:Porter" })).toBe("Already recorded as shipped via Porter");
  });

  it("never invites a second try while a shipment may already be booked", () => {
    expect(whyNoNewShipment({ ...READY, awbNumber: "PENDING" })).toContain("Don't create it again");
    expect(whyNoNewShipment({ ...READY, awbNumber: "PENDING", fulfillmentStatus: "cancelled" })).toContain(
      "cancel it there",
    );
  });
});

describe("whyNotAttachable", () => {
  it("also takes a number for a parcel already on its way, or the rest of a partly refunded order", () => {
    expect(whyNotAttachable({ ...READY, fulfillmentStatus: "out_for_delivery" })).toBeNull();
    expect(whyNotAttachable({ ...READY, paymentStatus: "partially_refunded" })).toBeNull();
  });

  it.each(["cancelled", "returned", "delivered"] as const)("refuses an order that is %s", (fulfillmentStatus) => {
    expect(whyNotAttachable({ ...READY, fulfillmentStatus })).toBe(`Order is ${fulfillmentStatus}`);
  });

  it("doesn't take an unpaid prepaid order for a COD one", () => {
    expect(whyNotAttachable({ ...READY, paymentStatus: "cod_pending" })).toBe("Order is not paid yet");
  });
});

describe("a shipment recorded by hand", () => {
  it("is saved with the carrier and the reference, if there is one", () => {
    expect(manualShipmentReference(" Porter ", " ORD-9921 ")).toBe("MANUAL:Porter · ORD-9921");
    expect(manualShipmentReference("hand-delivered", " ")).toBe("MANUAL:hand-delivered");
    expect(isManualShipmentRef(manualShipmentReference("Porter"))).toBe(true);
  });

  it("fits the column at the longest it allows, and is refused one character later", () => {
    const longest = "x".repeat(44);
    expect(manualShipmentProblem("Porter", longest)).toBeNull();
    expect(manualShipmentReference("Porter", longest)).toHaveLength(AWB_MAX_LENGTH);
    expect(manualShipmentProblem("Porter", `${longest}x`)).toContain("this is 54");
  });

  it("needs a carrier", () => {
    expect(manualShipmentProblem("  ", "ORD-1")).toContain("required");
  });
});

it.each([
  ["1234567890123", true],
  ["MANUAL:India Post · EK123", false],
  ["Porter ORD-9921", false],
  ["EK123456789IN", false],
  ["porter", false],
  ["PENDING", false],
  ["", false],
  [null, false],
])("isDelhiveryWaybill(%s) is %s", (awb, expected) => {
  expect(isDelhiveryWaybill(awb)).toBe(expected);
});
