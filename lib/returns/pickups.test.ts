/**
 * Finding the pickup that was booked in Delhivery's panel. Runs the real check,
 * and the real reading of Delhivery's answer, against a small in-memory shop;
 * only Delhivery's side is made up, in the shape it answered on Dec 24, 2026.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  shop: null as unknown as ReturnType<
    typeof import("@/lib/test-utils/fake-returns-shop").createReturnsShop
  >,
  asked: [] as string[],
  answer: {} as unknown,
  beforeAnswer: () => {},
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.shop.db;
  },
  schema: await import("@/lib/db/schema"),
}));

import { createReturnsShop, item, returnOf } from "@/lib/test-utils/fake-returns-shop";
import { syncReturnPickups } from "./pickups";

const shipment = (AWB: string, OrderType: string, StatusType: string) => ({
  Shipment: { AWB, OrderType, ReferenceNo: "AARNA-000123", Status: { StatusType } },
});
const DELIVERY = shipment("FORWARD", "Pre-paid", "UD");
const pickup = (awb: string, statusType = "PP") => shipment(awb, "Pickup", statusType);
const delhiveryHas = (...shipments: object[]) => void (h.answer = { ShipmentData: shipments });

function open(...returns: Parameters<typeof returnOf>[1][]) {
  const ids = returns.map((_, i) => `item${i}`);
  h.shop = createReturnsShop({
    items: ids.map((id) => item(id, 100000)),
    returns: returns.map((over, i) => returnOf(ids[i], over)),
  });
}
const saved = () => h.shop.state.returns.map((r) => r.delhiveryReversePickupId);

beforeEach(() => {
  h.asked = [];
  h.beforeAnswer = () => {};
  delhiveryHas(DELIVERY);
  vi.stubEnv("DELHIVERY_API_TOKEN", "test-token");
  vi.stubEnv("DELHIVERY_API_BASE_URL", "https://delhivery.test");
  vi.stubGlobal("fetch", async (url: string) => {
    h.asked.push(url);
    h.beforeAnswer();
    if (h.answer instanceof Error) throw h.answer;
    return new Response(JSON.stringify(h.answer));
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("the pickup check", () => {
  it("looks under the order's own number and saves the pickup, not the original delivery", async () => {
    open({ status: "approved" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1"));
    expect(await syncReturnPickups()).toEqual({ checked: 1, updated: 1, errors: 0 });
    expect(h.asked).toEqual(["https://delhivery.test/api/v1/packages/json/?ref_ids=AARNA-000123"]);
    expect(saved()).toEqual(["PICKUP-1"]);
  });

  it("leaves an approved return without one until it's booked", async () => {
    open({ status: "approved" });
    delhiveryHas(DELIVERY, shipment("FORWARD-COD", "COD", "UD"));
    expect(await syncReturnPickups()).toEqual({ checked: 1, updated: 0, errors: 0 });
    h.answer = { Error: "No such waybill or Order Id found" };
    expect(await syncReturnPickups()).toEqual({ checked: 1, updated: 0, errors: 0 });
    expect(saved()).toEqual([null]);
  });

  it("looks only at pieces that are still to come back", async () => {
    open(
      ...["requested", "rejected", "received", "refunded", "exchange_shipped"].map((status) => ({ status })),
    );
    delhiveryHas(pickup("PICKUP-1"));
    expect((await syncReturnPickups()).checked).toBe(0);
    expect(h.asked).toEqual([]);
  });

  it("covers an exchange, and a piece the courier already has", async () => {
    open({ status: "picked", type: "exchange" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1", "PU"));
    await syncReturnPickups();
    expect(saved()).toEqual(["PICKUP-1"]);
  });

  it("ignores a cancelled pickup, and moves on to the next one booked", async () => {
    open({ status: "approved" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1", "CN"));
    await syncReturnPickups();
    expect(saved()).toEqual([null]);

    delhiveryHas(DELIVERY, pickup("PICKUP-1", "CN"), pickup("PICKUP-2"));
    await syncReturnPickups();
    expect(saved()).toEqual(["PICKUP-2"]);
  });

  it("takes a saved pickup off once Delhivery cancels it", async () => {
    open({ status: "approved", delhiveryReversePickupId: "PICKUP-1" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1", "CN"));
    expect((await syncReturnPickups()).updated).toBe(1);
    expect(saved()).toEqual([null]);
  });

  it("keeps a saved pickup when Delhivery doesn't mention it, or can't be reached", async () => {
    open({ status: "approved", delhiveryReversePickupId: "PICKUP-1" });
    delhiveryHas(DELIVERY, pickup("PICKUP-2"));
    expect(await syncReturnPickups()).toEqual({ checked: 1, updated: 0, errors: 0 });
    for (const answer of [new Error("socket hang up"), { Error: "Please try later" }]) {
      h.answer = answer;
      expect(await syncReturnPickups()).toEqual({ checked: 1, updated: 0, errors: 1 });
    }
    expect(saved()).toEqual(["PICKUP-1"]);
  });

  it("never takes a finished pickup: it was for a piece that's already back", async () => {
    // Handled before the site kept these numbers, so nothing says it's used.
    open({ status: "refunded" }, { status: "approved" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1", "DL"));
    await syncReturnPickups();
    expect(saved()).toEqual([null, null]);
  });

  it("keeps a saved pickup once it's finished", async () => {
    open({ status: "approved", delhiveryReversePickupId: "PICKUP-1" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1", "DL"));
    await syncReturnPickups();
    expect(saved()).toEqual(["PICKUP-1"]);
  });

  it("gives two pieces of one order a pickup each, oldest first, and never the same one", async () => {
    open({ status: "approved" }, { status: "approved" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1"));
    await syncReturnPickups();
    expect(saved()).toEqual(["PICKUP-1", null]);
    expect(h.shop.queries[0].orderBy).toEqual(['"returns"."created_at" asc']);

    delhiveryHas(DELIVERY, pickup("PICKUP-1"), pickup("PICKUP-2"));
    await syncReturnPickups();
    expect(saved()).toEqual(["PICKUP-1", "PICKUP-2"]);
  });

  it("doesn't reuse a pickup noted on a request that's closed", async () => {
    open({ status: "rejected", delhiveryReversePickupId: "PICKUP-1" }, { status: "approved" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1"));
    await syncReturnPickups();
    expect(saved()).toEqual(["PICKUP-1", null]);
  });

  it("writes nothing if the return moved on while Delhivery was answering", async () => {
    open({ status: "approved" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1"));
    h.beforeAnswer = () => void (h.shop.state.returns[0].status = "rejected");
    expect((await syncReturnPickups()).updated).toBe(0);
    expect(saved()).toEqual([null]);
  });

  it("writes nothing over a number another run saved meanwhile", async () => {
    open({ status: "approved" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1"));
    h.beforeAnswer = () => void (h.shop.state.returns[0].delhiveryReversePickupId = "PICKUP-2");
    expect((await syncReturnPickups()).updated).toBe(0);
    expect(saved()).toEqual(["PICKUP-2"]);
  });

  it("carries on with the others when one can't be saved", async () => {
    open({ status: "approved" }, { status: "approved" });
    delhiveryHas(DELIVERY, pickup("PICKUP-1"));
    h.shop.failOn = (q) =>
      q.op === "update" && q.where.includes("'ret-item0'") ? new Error("statement timeout") : null;
    expect(await syncReturnPickups()).toEqual({ checked: 2, updated: 1, errors: 1 });
    expect(saved()).toEqual([null, "PICKUP-1"]);
  });
});
