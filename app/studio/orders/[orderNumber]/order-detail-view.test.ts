/**
 * What the order page offers and warns about, for an order in each state. The
 * real component, rendered to HTML; its buttons are covered by the actions' own
 * tests (lib/actions/admin/orders.test.ts).
 */
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/lib/actions/admin/orders", () => ({}));

import { OrderDetailView } from "./order-detail-view";

type Order = ComponentProps<typeof OrderDetailView>["order"];

const PAID = {
  id: "o1",
  orderNumber: "AARNA-1",
  email: "customer@example.com",
  paymentMethod: "prepaid",
  paymentStatus: "paid",
  fulfillmentStatus: "processing",
  awbNumber: null,
  invoiceNumber: "AL/26-27/00001",
  subtotal: 214800,
  total: 214800,
  shippingFee: 0,
  codFee: 0,
  discount: 0,
  shippingAddress: null,
  createdAt: new Date("2026-12-01T06:00:00Z"),
  items: [],
  creditNotes: [],
} as unknown as Order;

const page = (over: Partial<Order>) =>
  renderToStaticMarkup(createElement(OrderDetailView, { order: { ...PAID, ...over } }));

const REFUND_DUE = "₹2,148 was paid and still has to be refunded in Razorpay.";

it.each(["cancelled", "returned"] as const)("asks for the refund on a paid order that is %s, until it is done", (fulfillmentStatus) => {
  expect(page({ fulfillmentStatus })).toContain(REFUND_DUE);
  expect(page({ fulfillmentStatus, paymentStatus: "refunded" })).not.toContain("refund due");
});

it("doesn't ask for a refund on an order that is going ahead", () => {
  expect(page({})).not.toContain("refund due");
  expect(page({ fulfillmentStatus: "delivered" })).not.toContain("refund due");
});

it("says there is nothing to refund on a cancelled COD order", () => {
  const html = page({ fulfillmentStatus: "cancelled", paymentMethod: "cod", paymentStatus: "cod_pending" });
  expect(html).toContain("nothing to refund");
  expect(html).not.toContain("refund due");
});

it("asks for the cash only while it is due", () => {
  const cod = (over: Partial<Order>) => page({ paymentMethod: "cod", fulfillmentStatus: "delivered", ...over });
  const DUE = "marked as collected. Press this once you have it.";
  const AUTOMATIC = "own delivered update also marks it";
  expect(cod({ paymentStatus: "cod_pending", awbNumber: "WB1" })).toContain(DUE);
  expect(cod({ paymentStatus: "cod_pending", awbNumber: "WB1" })).toContain(AUTOMATIC);
  // Nothing reports a delivery Delhivery didn't make.
  expect(cod({ paymentStatus: "cod_pending", awbNumber: "MANUAL:Porter" })).not.toContain(AUTOMATIC);
  expect(cod({ paymentStatus: "cod_pending", awbNumber: null })).not.toContain(AUTOMATIC);
  expect(cod({ paymentStatus: "partially_refunded", awbNumber: "WB1" })).not.toContain(DUE);
});

it("offers the confirmation email again only while the order stands", () => {
  expect(page({})).toMatch(/resend confirmation/i);
  expect(page({ fulfillmentStatus: "cancelled" })).not.toMatch(/resend confirmation/i);
  expect(page({ fulfillmentStatus: "returned" })).not.toMatch(/resend confirmation/i);
});

it("only offers to attach an AWB where that would be accepted", () => {
  const field = "Paste AWB from Delhivery";
  expect(page({})).toContain(field);
  expect(page({ paymentStatus: "pending" })).not.toContain(field);
  expect(page({ fulfillmentStatus: "cancelled" })).not.toContain(field);
  expect(page({ fulfillmentStatus: "shipped", awbNumber: "WB1" })).toContain("Replace shipment");
  expect(page({ fulfillmentStatus: "delivered", awbNumber: "WB1" })).not.toContain("Replace shipment");
});

it("sends an order left at PENDING to the AWB field, not to a second shipment", () => {
  const html = page({ awbNumber: "PENDING" });
  expect(html).toContain("Don&#x27;t create it again");
  expect(html).toContain("Paste AWB from Delhivery");
  expect(html).not.toMatch(/value="PENDING"/);
});
