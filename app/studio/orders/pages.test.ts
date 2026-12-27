/**
 * The order pages when loading fails. A failed load used to look exactly like
 * having no orders (or, for one order, like it doesn't exist), so what's asserted
 * is that it says so. The real pages, rendered to HTML.
 */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getAdminOrders: vi.fn(),
  getAdminOrderDetail: vi.fn(),
  getMyOrders: vi.fn(),
  checkServiceability: vi.fn(),
}));

vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  notFound: () => {
    throw new Error("404");
  },
}));
vi.mock("@/lib/db", async () => ({ db: {}, schema: await import("@/lib/db/schema") }));
vi.mock("@/components/admin/auto-submit-form", () => ({ AutoSubmitForm: () => null }));
vi.mock("@/lib/actions/admin/orders", () => ({
  getAdminOrders: h.getAdminOrders,
  getAdminOrderDetail: h.getAdminOrderDetail,
}));
vi.mock("./orders-table", () => ({ OrdersTable: () => null }));
vi.mock("./[orderNumber]/order-detail-view", () => ({
  OrderDetailView: (p: { delhiveryMayRefuse: string | null }) => (p.delhiveryMayRefuse ? `WARNED: ${p.delhiveryMayRefuse}` : "NOT WARNED"),
}));
vi.mock("@/lib/delhivery", () => ({ checkServiceability: h.checkServiceability }));
vi.mock("@/lib/actions/account", () => ({ getMyOrders: h.getMyOrders, getMyReturns: async () => [] }));
vi.mock("@/lib/actions/reviews", () => ({ getReviewableItems: async () => [] }));
vi.mock("@/components/storefront/rate-product-button", () => ({ RateProductButton: () => null }));
vi.mock("@/components/storefront/return-exchange-item-button", () => ({ ReturnExchangeItemButton: () => null }));

import AccountOrdersPage from "@/app/(storefront)/account/orders/page";
import AdminOrderDetailPage from "./[orderNumber]/page";
import AdminOrdersPage from "./page";

const html = async (page: Promise<ReactElement>) => renderToStaticMarkup(await page);
const adminList = () => html(AdminOrdersPage({ searchParams: Promise.resolve({ payment: "paid", page: "2" }) }));
const adminOrder = () => html(AdminOrderDetailPage({ params: Promise.resolve({ orderNumber: "AARNA-1" }) }));
const myOrders = () => html(AccountOrdersPage());

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("the admin's order list", () => {
  it("says it couldn't load", async () => {
    h.getAdminOrders.mockRejectedValueOnce(new Error("statement timeout"));
    const page = await adminList();
    expect(page).toContain("Couldn&#x27;t load orders");
    expect(page).not.toContain("No orders match");
  });

  it("still says when nothing matches", async () => {
    h.getAdminOrders.mockResolvedValueOnce({ items: [], total: 0, page: 1, pageSize: 30 });
    expect(await adminList()).toContain("No orders match");
  });
});

describe("the admin's order page", () => {
  it("says it couldn't load", async () => {
    h.getAdminOrderDetail.mockRejectedValueOnce(new Error("statement timeout"));
    expect(await adminOrder()).toContain("Couldn&#x27;t load this order");
  });

  it("is a real 404 for an order that doesn't exist", async () => {
    h.getAdminOrderDetail.mockResolvedValueOnce(null);
    await expect(adminOrder()).rejects.toThrow("404");
  });

  describe("asks Delhivery about the pincode of an order still to be shipped", () => {
    const order = (over = {}) =>
      h.getAdminOrderDetail.mockResolvedValueOnce({
        orderNumber: "AARNA-1",
        createdAt: new Date("2026-12-27T06:00:00Z"),
        paymentMethod: "prepaid",
        paymentStatus: "paid",
        fulfillmentStatus: "processing",
        awbNumber: null,
        shippingAddress: { pincode: "682555" },
        ...over,
      });
    beforeEach(() => {
      h.checkServiceability.mockReset().mockResolvedValue({ serviceable: false });
    });

    it("warns when it doesn't deliver there", async () => {
      order();
      expect(await adminOrder()).toContain("WARNED: delivery");
      expect(h.checkServiceability).toHaveBeenCalledWith("682555");
    });

    it("warns when it delivers but doesn't collect cash, only for Cash on Delivery", async () => {
      h.checkServiceability.mockResolvedValue({ serviceable: true, codServiceable: false });
      order({ paymentMethod: "cod", paymentStatus: "cod_pending" });
      expect(await adminOrder()).toContain("WARNED: cash");
      // Paid before delivery: it's booked as prepaid.
      order({ paymentMethod: "cod" });
      expect(await adminOrder()).toContain("NOT WARNED");
      order();
      expect(await adminOrder()).toContain("NOT WARNED");
    });

    it("doesn't when it does both", async () => {
      h.checkServiceability.mockResolvedValue({ serviceable: true, codServiceable: true });
      order({ paymentMethod: "cod", paymentStatus: "cod_pending" });
      expect(await adminOrder()).toContain("NOT WARNED");
    });

    it.each([
      ["already has a shipment", { awbNumber: "WB1", fulfillmentStatus: "shipped" }],
      ["isn't paid", { paymentStatus: "pending" }],
      ["was cancelled", { fulfillmentStatus: "cancelled" }],
      ["has no address", { shippingAddress: null }],
    ])("doesn't ask when the order %s", async (_name, over) => {
      order(over);
      expect(await adminOrder()).toContain("NOT WARNED");
      expect(h.checkServiceability).not.toHaveBeenCalled();
    });

    it("still opens the order when Delhivery fails or never answers", async () => {
      h.checkServiceability.mockRejectedValueOnce(new Error("503"));
      order();
      expect(await adminOrder()).toContain("NOT WARNED");

      vi.useFakeTimers();
      h.checkServiceability.mockReturnValueOnce(new Promise(() => {}));
      order();
      const page = adminOrder();
      await vi.advanceTimersByTimeAsync(3000);
      expect(await page).toContain("NOT WARNED");
      vi.useRealTimers();
    });
  });
});

describe("the customer's orders", () => {
  it("says they didn't load, never that there are none", async () => {
    h.getMyOrders.mockRejectedValueOnce(new Error("statement timeout"));
    const page = await myOrders();
    expect(page).toContain("Your orders didn&#x27;t load");
    expect(page).toContain('href="/account/orders"');
    expect(page).not.toContain("No orders yet");
  });

  it("still welcomes a customer without orders", async () => {
    h.getMyOrders.mockResolvedValueOnce([]);
    expect(await myOrders()).toContain("No orders yet");
  });

  it("shows the date in India, not the server's", async () => {
    h.getMyOrders.mockResolvedValueOnce([
      {
        id: "o1",
        orderNumber: "AARNA-1",
        createdAt: new Date("2026-12-04T20:00:00Z"), // 1:30 am on the 5th in India
        paymentStatus: "paid",
        fulfillmentStatus: "processing",
        awbNumber: null,
        total: 214800,
        items: [],
      },
    ]);
    expect(await myOrders()).toMatch(/Placed 5 Dec/);
  });

  it.each([
    ["55173410002726", true],
    ["MANUAL:Porter · ORD-9921", false],
    ["porter", false], // how older Porter deliveries were typed in
  ])("only links to Delhivery for a real courier number (%s)", async (awbNumber, linked) => {
    h.getMyOrders.mockResolvedValueOnce([
      {
        id: "o1",
        orderNumber: "AARNA-1",
        createdAt: new Date("2026-12-04T20:00:00Z"),
        paymentStatus: "paid",
        fulfillmentStatus: "shipped",
        awbNumber,
        total: 214800,
        items: [],
      },
    ]);
    const page = await myOrders();
    expect(page.includes("delhivery.com")).toBe(linked);
    expect(page).not.toContain("MANUAL:");
  });
});
