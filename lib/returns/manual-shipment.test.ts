import { describe, expect, it } from "vitest";
import {
  isManualShipmentRef,
  MANUAL_SHIPMENT_LIKE,
  MANUAL_SHIPMENT_PREFIX,
  MANUAL_SHIPMENT_TEXT_MAX,
  manualShipmentText,
} from "./manual-shipment";

describe("manual shipment references", () => {
  it("recognises a reference recorded by hand", () => {
    expect(isManualShipmentRef("MANUAL:Porter · ORD-9921")).toBe(true);
    expect(isManualShipmentRef("MANUAL:hand-delivered")).toBe(true);
  });

  it("does not mistake a Delhivery waybill, a placeholder or nothing for one", () => {
    expect(isManualShipmentRef("55173410000044")).toBe(false);
    expect(isManualShipmentRef("PENDING")).toBe(false);
    expect(isManualShipmentRef("")).toBe(false);
    expect(isManualShipmentRef(null)).toBe(false);
    expect(isManualShipmentRef(undefined)).toBe(false);
  });

  it("is case-sensitive and only counts the prefix at the start", () => {
    expect(isManualShipmentRef("manual:Porter")).toBe(false);
    expect(isManualShipmentRef("AWB MANUAL:123")).toBe(false);
  });

  it("builds the SQL pattern from the same prefix", () => {
    expect(MANUAL_SHIPMENT_LIKE).toBe(`${MANUAL_SHIPMENT_PREFIX}%`);
    expect(MANUAL_SHIPMENT_LIKE).toBe("MANUAL:%");
  });

  it("joins the courier and its reference, and drops an empty reference", () => {
    expect(manualShipmentText(" Porter ", " ORD-9921 ")).toBe("Porter · ORD-9921");
    expect(manualShipmentText("hand-delivered", "  ")).toBe("hand-delivered");
    expect(manualShipmentText("hand-delivered")).toBe("hand-delivered");
  });

  it("leaves room for the prefix in the 60-character column", () => {
    const longest = MANUAL_SHIPMENT_PREFIX + "x".repeat(MANUAL_SHIPMENT_TEXT_MAX);
    expect(longest).toHaveLength(60);
  });
});
