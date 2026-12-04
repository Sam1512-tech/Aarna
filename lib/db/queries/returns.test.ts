/**
 * The exchange tracking sweep must only ever ask Delhivery about shipments
 * Delhivery actually carries. A replacement recorded by hand (Porter, in person)
 * is stored as `MANUAL:…` — not a waybill — so tracking it fails every run.
 *
 * The database and Delhivery are replaced with recorders, so what's asserted is
 * exactly what the sweep would have asked Delhivery.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  function chain(result: () => unknown) {
    const c: Record<string, unknown> = {};
    for (const m of ["from", "where", "limit", "set", "returning"]) c[m] = () => c;
    c.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(result()).then(res, rej);
    return c;
  }
  return {
    chain,
    trackShipment: vi.fn(),
    notLike: vi.fn((..._args: unknown[]) => ({})),
    state: { selectQueue: [] as unknown[][], updateResult: [] as unknown[] },
  };
});

vi.mock("drizzle-orm", () => ({
  and: () => ({}),
  eq: () => ({}),
  isNotNull: () => ({}),
  notLike: h.notLike,
}));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => fn() }));
vi.mock("@/lib/db", () => {
  const table = () => new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : `col:${String(p)}`) });
  const schema = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : table()) });
  const db = {
    select: () => h.chain(() => h.state.selectQueue.shift() ?? []),
    update: () => h.chain(() => h.state.updateResult),
  };
  return { db, schema };
});
vi.mock("@/lib/delhivery", () => ({
  trackShipment: h.trackShipment,
  mapDelhiveryStatus: (label: string) => (label === "Delivered" ? "delivered" : "shipped"),
}));
vi.mock("@/lib/security/alert-admin", () => ({ alertAdminSuspiciousActivity: vi.fn() }));

import { syncInFlightExchangeShipmentStatuses } from "./returns";

const trackingFor = (status: string) => ({
  ShipmentData: [{ Shipment: { Status: { Status: status, StatusType: "DL" } } }],
});

beforeEach(() => {
  h.trackShipment.mockReset();
  h.notLike.mockClear();
  h.state.selectQueue = [];
  h.state.updateResult = [];
});

describe("the exchange tracking sweep", () => {
  it("never asks Delhivery about a replacement that was recorded by hand", async () => {
    h.state.selectQueue = [
      [{ outboundAwb: "MANUAL:Porter · ORD-9921" }, { outboundAwb: "MANUAL:hand-delivered" }],
    ];
    const result = await syncInFlightExchangeShipmentStatuses();
    expect(h.trackShipment).not.toHaveBeenCalled();
    expect(result).toEqual({ checked: 0, updated: 0, newlyDelivered: 0, errors: 0 });
  });

  it("still checks a Delhivery-booked replacement sitting next to a manual one", async () => {
    h.state.selectQueue = [[{ outboundAwb: "MANUAL:Porter" }, { outboundAwb: "55173410000044" }]];
    h.trackShipment.mockResolvedValue(trackingFor("In Transit"));
    const result = await syncInFlightExchangeShipmentStatuses();
    expect(h.trackShipment).toHaveBeenCalledTimes(1);
    expect(h.trackShipment).toHaveBeenCalledWith("55173410000044");
    expect(result.checked).toBe(1);
    expect(result.errors).toBe(0);
  });

  it("still moves a Delhivery-booked replacement to delivered when Delhivery says so", async () => {
    h.state.selectQueue = [
      [{ outboundAwb: "55173410000044" }],
      [{ id: "ret-1", status: "exchange_shipped" }], // applyExchangeShipmentStatus's lookup
    ];
    h.state.updateResult = [{ id: "ret-1" }];
    h.trackShipment.mockResolvedValue(trackingFor("Delivered"));
    const result = await syncInFlightExchangeShipmentStatuses();
    expect(result).toEqual({ checked: 1, updated: 1, newlyDelivered: 1, errors: 0 });
  });

  it("asks the database to leave manual references out too, not just the loop", async () => {
    await syncInFlightExchangeShipmentStatuses();
    expect(h.notLike).toHaveBeenCalledTimes(1);
    expect(h.notLike.mock.calls[0]?.[1]).toBe("MANUAL:%");
  });
});
