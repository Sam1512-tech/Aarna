/** The 5-minute job runs all five checks, and one failing doesn't stop the rest. */
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  orders: vi.fn(),
  exchanges: vi.fn(),
  pickups: vi.fn(),
  holds: vi.fn(),
  lost: vi.fn(),
}));
vi.mock("@/lib/db/queries/orders", () => ({
  syncInFlightShipmentStatuses: h.orders,
  releaseExpiredCheckoutHolds: h.holds,
}));
vi.mock("@/lib/db/queries/returns", () => ({ syncInFlightExchangeShipmentStatuses: h.exchanges }));
vi.mock("@/lib/returns/pickups", () => ({ syncReturnPickups: h.pickups }));
vi.mock("@/lib/orders/lost-parcels", () => ({ reportLostParcels: h.lost }));

import { GET } from "./route";

const run = (secret = "s3cret") =>
  GET(new Request("https://aarna.test/api/cron", { headers: { authorization: `Bearer ${secret}` } }));

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", "s3cret");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const [name, job] of Object.entries(h)) job.mockReset().mockResolvedValue({ did: name });
});

it("reports what each check did", async () => {
  expect(await (await run()).json()).toEqual({
    ok: true,
    orders: { did: "orders" },
    exchanges: { did: "exchanges" },
    returnPickups: { did: "pickups" },
    releasedHolds: { did: "holds" },
    lostParcels: { did: "lost" },
  });
});

it.each([
  ["orders", "orders"],
  ["exchanges", "exchanges"],
  ["pickups", "returnPickups"],
  ["holds", "releasedHolds"],
  ["lost", "lostParcels"],
] as const)("says so when %s fails, and still runs the rest", async (job, key) => {
  h[job].mockRejectedValue(new Error("pooler timeout"));
  const body = await (await run()).json();
  expect(body).toMatchObject({ ok: false, [key]: { error: "Error: pooler timeout" } });
  for (const other of Object.values(h)) expect(other).toHaveBeenCalledTimes(1);
});

it("does nothing for anyone without the secret", async () => {
  expect((await run("guess")).status).toBe(401);
  for (const job of Object.values(h)) expect(job).not.toHaveBeenCalled();
});
