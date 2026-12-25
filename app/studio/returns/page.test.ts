/**
 * What the admin sees, and can click, for each kind of request. Renders the real
 * page; only the data behind it is made up.
 */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ rows: [] as object[] | null }));

vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/actions/admin/returns", () => ({
  getAdminReturns: async () => {
    if (!h.rows) throw new Error("connection dropped");
    return { items: h.rows, total: h.rows.length, page: 1, pageSize: 60 };
  },
}));

import AdminReturnsPage from "./page";

const EXCHANGE = {
  type: "exchange",
  refundAmount: 0,
  desiredProductTitle: "Aura Dress",
  desiredSize: "L",
  desiredStock: 0,
};

const see = (...rows: object[]): Promise<string> => {
  h.rows = rows.map((over) => ({
    id: "ret-1",
    status: "requested",
    type: "return",
    reason: "Too loose",
    reasonCategory: "size_fit",
    refundAmount: 70100,
    photos: [],
    rejectionReason: null,
    adminNote: null,
    qcOutcome: null,
    createdAt: new Date(),
    resolvedAt: null,
    paymentMethod: "prepaid",
    orderId: "order-1",
    orderNumber: "AARNA-000123",
    productTitle: "Aura Dress",
    quantity: 1,
    lineTotal: 100000,
    paidAmount: 80000,
    discount: 40000,
    reversePickupAwb: null,
    outboundAwb: null,
    replacementReserved: false,
    ...over,
  }));
  return render();
};

async function render() {
  const page = (await AdminReturnsPage({ searchParams: Promise.resolve({}) })) as ReactElement;
  return renderToStaticMarkup(page)
    .replace(/<option[^>]*>[^<]*<\/option>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
}

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));

describe("an exchange after inspection", () => {
  const SHIP = /Ship replacement|Shipped a different way/;

  it("that passed can be shipped, and its replacement is put aside", async () => {
    const text = await see({ ...EXCHANGE, status: "refunded", qcOutcome: "pass", replacementReserved: true });
    expect(text).toMatch(SHIP);
    expect(text).toContain("swap approved");
    expect(text).toContain("put aside for this exchange");
    expect(text).not.toContain("Out of stock");
  });

  it("that passed can have its approval undone only while the replacement is held", async () => {
    const PASSED = { ...EXCHANGE, status: "refunded", qcOutcome: "pass" };
    const UNDO = "Replacement not going out?";
    expect(await see({ ...PASSED, replacementReserved: true })).toContain(UNDO);
    expect(await see({ ...PASSED, replacementReserved: false })).not.toContain(UNDO);
    expect(await see({ ...PASSED, replacementReserved: true, outboundAwb: "PENDING" })).not.toContain(UNDO);
  });

  it("that was undone says the customer's piece is already in stock", async () => {
    const IN_STOCK = "already in stock";
    expect(await see({ ...EXCHANGE, status: "received", passUndone: true })).toContain(IN_STOCK);
    expect(await see({ ...EXCHANGE, status: "received", passUndone: false })).not.toContain(IN_STOCK);
  });

  it("that failed can't be, and says why", async () => {
    const text = await see({ ...EXCHANGE, status: "refunded", qcOutcome: "fail", adminNote: "Marks on the collar" });
    expect(text).not.toMatch(SHIP);
    expect(text).toContain("no replacement to send");
    expect(text).toContain("Marks on the collar");
    expect(text).not.toContain("swap approved");
  });

  it("with a shipment that never finished saving warns instead of offering another", async () => {
    const text = await see({ ...EXCHANGE, status: "refunded", qcOutcome: "pass", outboundAwb: "PENDING" });
    expect(text).not.toMatch(SHIP);
    expect(text).toContain("AARNA-000123-EXC");
    expect(text).toContain("Don't send a second parcel");
  });
});

describe("the courier pickup", () => {
  it("shows its number once booked", async () => {
    const text = await see({ status: "approved", reversePickupAwb: "PICKUP-1" });
    expect(text).toContain("AWB PICKUP-1");
    expect(text).toContain("If Delhivery cancels it, book another");
    expect(text).not.toContain("No pickup yet");
    // The courier already has it.
    const picked = await see({ status: "picked", reversePickupAwb: "PICKUP-1" });
    expect(picked).toContain("AWB PICKUP-1");
    expect(picked).not.toContain("book another");
  });

  it("says to look in Delhivery's panel before booking one, when there's none", async () => {
    const text = await see({ status: "approved" });
    expect(text).toContain("No pickup yet");
    expect(text).toContain("Look for AARNA-000123 in Delhivery's panel. If no pickup is booked there, book one.");
    expect(await see({ status: "requested" })).not.toContain("No pickup yet");
  });

  it("names the pickup on the order's other piece, which may be for this one", async () => {
    const NAMED = "Pickup PICKUP-1 is booked for this order and shown on its other piece.";
    const other = { id: "ret-2", reversePickupAwb: "PICKUP-1" };
    expect(await see({ status: "approved" }, { ...other, status: "approved" })).toContain(NAMED);
    expect(
      await see({ status: "approved" }, { id: "ret-3", status: "approved" }, { ...other, status: "picked" }),
    ).toContain(NAMED);
    // Not one that's over, and not another order's.
    expect(await see({ status: "approved" }, { ...other, status: "refunded" })).not.toContain(NAMED);
    expect(await see({ status: "approved" }, { ...other, status: "approved", orderId: "order-2" })).not.toContain(NAMED);
  });
});

describe("money", () => {
  it("shows the ₹99 taken off what was paid, not off the list price", async () => {
    const text = await see({});
    expect(text).toContain("Refund ₹701");
    expect(text).toContain("₹800 item after coupon − ₹99 return shipping");
  });

  it("promises no refund on a rejected request", async () => {
    expect(await see({ status: "rejected", rejectionReason: "not_eligible" })).not.toContain("Refund ₹");
  });

  it("asks for the cash to be marked before a Cash on Delivery refund is sent", async () => {
    const COD = { paymentMethod: "cod", status: "refund_pending", qcOutcome: "pass" };
    const due = await see({ ...COD, paymentStatus: "cod_pending" });
    expect(due).toContain("Cash not marked as collected");
    expect(due).not.toContain("Mark refund sent");

    const paid = await see({ ...COD, paymentStatus: "paid" });
    expect(paid).toContain("Mark refund sent");
    expect(paid).not.toContain("Cash not marked");
  });

  it("offers to record a dashboard refund only where Razorpay was used", async () => {
    const OFFER = "Refund already processed outside the app?";
    expect(await see({ status: "received" })).toContain(OFFER);
    expect(await see({ status: "received", paymentMethod: "cod" })).not.toContain(OFFER);
  });

  it("says when the refund already went out, and asks only for the inspection result", async () => {
    const text = await see({ status: "received", razorpayRefundId: "rfnd_1" });
    expect(text).toContain("Razorpay has paid this refund (rfnd_1)");
    expect(text).toContain("Quality check");
    expect(text).not.toContain("Refund already processed outside the app?");
  });
});

it("says it couldn't load, rather than showing an empty queue", async () => {
  h.rows = null;
  const text = await render();
  expect(text).toContain("Couldn't load returns");
  expect(text).not.toContain("queue is clear");
});
