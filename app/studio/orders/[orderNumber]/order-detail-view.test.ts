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

const page = (over: Partial<Order>, delhiveryMayRefuse?: "delivery" | "cash") =>
  renderToStaticMarkup(createElement(OrderDetailView, { order: { ...PAID, ...over }, delhiveryMayRefuse }));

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
  expect(cod({ paymentStatus: "cod_pending", awbNumber: "1234567890123" })).toContain(DUE);
  expect(cod({ paymentStatus: "cod_pending", awbNumber: "1234567890123" })).toContain(AUTOMATIC);
  // Nothing reports a delivery Delhivery didn't make.
  expect(cod({ paymentStatus: "cod_pending", awbNumber: "MANUAL:Porter" })).not.toContain(AUTOMATIC);
  expect(cod({ paymentStatus: "cod_pending", awbNumber: "EK123456789IN" })).not.toContain(AUTOMATIC);
  expect(cod({ paymentStatus: "cod_pending", awbNumber: null })).not.toContain(AUTOMATIC);
  expect(cod({ paymentStatus: "partially_refunded", awbNumber: "1234567890123" })).not.toContain(DUE);
});

it("says how the cash gets marked on a parcel still on its way", () => {
  const onItsWay = (awbNumber: string) =>
    page({ paymentMethod: "cod", paymentStatus: "cod_pending", fulfillmentStatus: "shipped", awbNumber });
  const AUTOMATIC = "Confirms automatically once Delhivery reports";
  expect(onItsWay("1234567890123")).toContain(AUTOMATIC);
  expect(onItsWay("MANUAL:Porter")).not.toContain(AUTOMATIC);
  expect(onItsWay("MANUAL:Porter")).toContain("Set the order to delivered once it has arrived");
});

it("lets the cash be marked before delivery, and taken back until it's delivered or with Delhivery", () => {
  const cod = (over: Partial<Order>) => page({ paymentMethod: "cod", paymentStatus: "cod_pending", ...over });
  const canMark = (over: Partial<Order>) => !cod(over).match(/<button[^>]*>(?:(?!<\/button>).)*mark cash collected/)![0].includes('disabled=""');
  const UNDO = "Not paid, or money sent back";

  expect(canMark({})).toBe(true);
  expect(canMark({ fulfillmentStatus: "shipped", awbNumber: "1234567890123" })).toBe(true);
  expect(canMark({ awbNumber: "PENDING" })).toBe(false);
  expect(cod({ awbNumber: "PENDING" })).toContain("A shipment is being created for this order, so this can&#x27;t change right now.");
  expect(canMark({ fulfillmentStatus: "cancelled" })).toBe(false);
  expect(canMark({ paymentStatus: "paid" })).toBe(false);

  const paid = (over: Partial<Order> = {}) => cod({ paymentStatus: "paid", ...over });
  expect(paid()).toContain("books it as prepaid");
  // Stays there: whoever marked it may not have called Delhivery yet.
  const WITH_DELHIVERY = "ask them to change it to prepaid, or the courier will ask for the cash again. Delhivery is already carrying this order, so it stays paid";
  expect(paid({ fulfillmentStatus: "shipped", awbNumber: "1234567890123" })).toContain(WITH_DELHIVERY);
  expect(paid({ fulfillmentStatus: "shipped", awbNumber: "MANUAL:Porter" })).not.toContain("Delhivery has it");
  expect(paid({ fulfillmentStatus: "delivered", awbNumber: "1234567890123" })).not.toContain("Delhivery has it");
  expect(paid({ awbNumber: "PENDING" })).toContain("A shipment is being created for this order");
  expect(paid()).toContain(UNDO);
  expect(paid({ fulfillmentStatus: "shipped", awbNumber: "MANUAL:Porter" })).toContain(UNDO);
  expect(paid({ fulfillmentStatus: "shipped", awbNumber: "1234567890123" })).not.toContain(UNDO);
  expect(paid({ fulfillmentStatus: "delivered" })).not.toContain(UNDO);
  expect(cod({})).not.toContain(UNDO);
  expect(page({})).not.toContain(UNDO);
});

it("says how a cancelled order that was paid before delivery gets cleared", () => {
  const html = page({ paymentMethod: "cod", fulfillmentStatus: "cancelled" });
  expect(html).toContain("₹2,148 was paid and still has to be refunded by UPI.");
  expect(html).toContain("Not paid, or money sent back…");
  expect(html).not.toContain("goes away once the refund is done");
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

it("says to try Delhivery once, or ship another way, where it may refuse the pincode", () => {
  const NOTE = "Delhivery may not deliver to pincode 682555";
  const shippingAddress = { pincode: "682555" };
  const html = page({ shippingAddress }, "delivery");
  expect(html).toContain(NOTE);
  // Both ways it names are there to press.
  expect(html).toContain("create shipment</button>");
  expect(html).toContain("Shipped a different way?</button>");
  expect(page({ shippingAddress })).not.toContain(NOTE);
  // Nothing left to advise once it's shipped.
  expect(page({ shippingAddress, awbNumber: "MANUAL:Porter", fulfillmentStatus: "shipped" }, "delivery")).not.toContain(NOTE);
});

it("says what still has to be collected when a Cash on Delivery order may have to go another way", () => {
  const shippingAddress = { pincode: "682555" };
  const cod = { shippingAddress, paymentMethod: "cod", paymentStatus: "cod_pending" } as const;
  const CASH = "₹2,148 still has to be collected from the customer.";
  expect(page(cod, "cash")).toContain("Delhivery may not collect cash at pincode 682555");
  expect(page(cod, "cash")).toContain(CASH);
  expect(page(cod, "delivery")).toContain("Delhivery may not deliver to pincode 682555");
  expect(page(cod, "delivery")).toContain(CASH);
  expect(page(cod)).not.toContain(CASH);
  expect(page({ shippingAddress }, "delivery")).not.toContain("still has to be collected");
});

it("says that delivered messages the customer, only where it does", () => {
  const HINT = "Setting it to delivered tells the customer on WhatsApp";
  const shipped = (awbNumber: string | null) => page({ fulfillmentStatus: "shipped", awbNumber });
  expect(shipped("MANUAL:Porter")).toContain(HINT);
  expect(shipped(null)).toContain(HINT);
  expect(shipped("1234567890123")).not.toContain(HINT);
  // Delivered isn't a choice yet, or any more.
  expect(page({})).not.toContain(HINT);
  expect(page({ fulfillmentStatus: "delivered", awbNumber: "MANUAL:Porter" })).not.toContain(HINT);
});

it("sends an order left at PENDING to the AWB field, not to a second shipment", () => {
  const html = page({ awbNumber: "PENDING" });
  expect(html).toContain("Don&#x27;t create it again");
  expect(html).toContain("Paste AWB from Delhivery");
  expect(html).not.toMatch(/value="PENDING"/);
});
