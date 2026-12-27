/**
 * `initCheckout` (lib/actions/checkout.ts) — placing an order.
 *
 * Runs the REAL action with everything outside it faked. What's asserted is what
 * must never happen: an order at a total nobody saw, a coupon priced on another
 * bag, a product taken off the shop still being sold, or pieces left set aside
 * for a payment that can't start.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const LINE = {
  variantId: "v1",
  productId: "p1",
  productSlug: "aura",
  productTitle: "Black Aura Dress",
  variantLabel: "M",
  imageUrl: null,
  unitPrice: 200000,
  quantity: 1,
  stock: 3,
  inStock: true,
};

const h = vi.hoisted(() => ({
  signedIn: true,
  bag: [] as Array<Record<string, unknown>>,
  /** What the bag holds by the time the COD order is being written. */
  bagInTx: null as null | Array<{ variantId: string; quantity: number }>,
  variant: { sku: "DR001-M", stock: 3, isActive: true, productStatus: "active" } as Record<string, unknown>,
  coupon: [] as Array<unknown>,
  priced: [] as Array<{ input: { subtotal: number; customerId: string | null }; inTx: boolean }>,
  order: [] as string[],
  released: [] as string[],
  razorpayFails: false,
  expiredFails: false,
  rateAllowed: true,
  paymentUnderWay: false,
  stillHolding: false,
  readBackFails: false,
  alerts: [] as Array<{ detail: string }>,
  whatsapps: 0,
  postal: { status: "unknown" },
  checkServiceability: vi.fn(),
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));
vi.mock("@/lib/razorpay", () => ({
  createRazorpayOrder: async () => {
    h.order.push("razorpay");
    if (h.razorpayFails) throw { error: { description: "BAD_GATEWAY" } };
    return { id: "rzp-1" };
  },
  razorpayApiErrorDetail: () => undefined,
}));
vi.mock("@/lib/delhivery", () => ({
  checkServiceability: h.checkServiceability,
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.signedIn ? { id: "cust-1" } : null } }) },
  }),
}));
vi.mock("@/lib/db/queries/customer-lookup", () => ({
  findCustomerForAuthUser: async () => ({ id: "cust-1", email: "asha@example.com" }),
}));
vi.mock("@/lib/actions/cart", () => ({
  getCart: async () => ({
    lines: h.bag,
    subtotal: h.bag.reduce((s, l) => s + (l.unitPrice as number) * (l.quantity as number), 0),
    itemCount: h.bag.length,
  }),
}));
vi.mock("@/lib/cart/coupon", () => ({
  priceCoupon: async (input: { subtotal: number; customerId: string | null }, exec?: unknown) => {
    h.priced.push({ input, inTx: exec !== undefined });
    return h.coupon.length > 1 ? h.coupon.shift() : h.coupon[0];
  },
}));
vi.mock("@/lib/security/rate-limit", () => ({
  RATE_LIMITS: { couponCheckoutByCustomer: {} },
  checkRateLimit: async () => ({ allowed: h.rateAllowed }),
}));
vi.mock("@/lib/db/queries/orders", () => ({
  buildInvoiceData: () => ({}),
  ensureInvoiceSequence: async () => undefined,
  getOrderById: async () => {
    if (h.readBackFails) throw new Error("canceling statement due to statement timeout");
    return {
      id: "order-1",
      orderNumber: "AARNA-001500",
      invoiceNumber: "AL/26-27/00001",
      shippingAddress: { fullName: "Asha Rao" },
      total: 204900,
    };
  },
  releaseExpiredCheckoutHolds: async () => {
    if (h.expiredFails) throw new Error("pooler hiccup");
    return 0;
  },
  releaseOrderHold: async (id: string) => {
    h.released.push(id);
    return true;
  },
}));
vi.mock("@/lib/invoice/generate", () => ({
  currentFinancialYear: () => "26-27",
  invoiceSequenceName: () => "invoice_seq_26_27",
  generateInvoicePdf: async () => Buffer.from("pdf"),
}));
vi.mock("@/lib/db/queries/whatsapp-preference", () => ({ saveWhatsAppChoice: async () => undefined }));
vi.mock("@/lib/resend", () => ({ sendEmail: async () => undefined }));
vi.mock("@/lib/whatsapp/notify", () => ({
  notifyWhatsApp: async () => void (h.whatsapps += 1),
  firstNameFromAddress: () => "Asha",
  rupees: String,
}));
vi.mock("@/lib/security/alert-admin", () => ({
  alertAdminSuspiciousActivity: async (a: { detail: string }) => void h.alerts.push(a),
}));
vi.mock("@/lib/checkout/india-postal", () => ({ fetchIndiaPostal: async () => h.postal }));
vi.mock("@/lib/checkout/abandoned-checkouts", () => ({
  releaseAbandonedCheckouts: async () => {
    h.order.push("release own abandoned");
    return { released: 0, paymentUnderWay: h.paymentUnderWay, stillHolding: h.stillHolding };
  },
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { PAYMENT_MAY_STILL_ARRIVE } from "@/lib/checkout/messages";
import { checkPincodeServiceability, initCheckout, releaseMyCheckoutHold } from "./checkout";

function answer(q: FakeQuery) {
  if (q.op === "execute") return q.where.includes("nextval") ? [{ seq: 1500 }] : [];
  if (q.op === "select" && q.table === "product_variants") return [h.variant];
  if (q.op === "select" && q.table === "carts") return [{ id: "cart-1" }];
  if (q.op === "select" && q.table === "cart_items") {
    return h.bagInTx ?? h.bag.map((l) => ({ variantId: l.variantId, quantity: l.quantity }));
  }
  if (q.op === "insert" && q.table === "orders") {
    h.order.push("order written");
    return [{ id: "order-1" }];
  }
  return [];
}

const INPUT = {
  email: "asha@example.com",
  shippingAddress: {
    fullName: "Asha Rao",
    phone: "9876543210",
    line1: "1 MG Road",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560001",
  },
  billingSameAsShipping: true,
  whatsappOptIn: true,
  paymentMethod: "prepaid" as const,
};
const orderRow = () => h.fake.queries.find((q) => q.op === "insert" && q.table === "orders")?.values as
  | Record<string, unknown>
  | undefined;

beforeEach(() => {
  vi.stubEnv("DELHIVERY_API_TOKEN", "token");
  h.signedIn = true;
  h.bag = [{ ...LINE }];
  h.bagInTx = null;
  h.variant = { sku: "DR001-M", stock: 3, isActive: true, productStatus: "active" };
  h.coupon = [{ ok: true, code: "WELCOME", discount: 20000 }];
  h.priced = [];
  h.order = [];
  h.released = [];
  h.razorpayFails = false;
  h.expiredFails = false;
  h.rateAllowed = true;
  h.paymentUnderWay = false;
  h.stillHolding = false;
  h.readBackFails = false;
  h.alerts = [];
  h.whatsapps = 0;
  h.postal = { status: "unknown" };
  h.checkServiceability.mockReset().mockResolvedValue({ serviceable: false, codServiceable: false });
  h.fake = createFakeDb(answer);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("initCheckout — which pincodes it takes", () => {
  it("doesn't ask what Delhivery does there, for either way of paying", async () => {
    await expect(initCheckout(INPUT)).resolves.toMatchObject({ paymentMethod: "prepaid" });
    expect(orderRow()).toMatchObject({ total: 200000 });

    h.fake = createFakeDb(answer);
    await expect(initCheckout({ ...INPUT, paymentMethod: "cod" })).resolves.toMatchObject({ paymentMethod: "cod" });
    expect(orderRow()).toMatchObject({ total: 204900, codFee: 4900, paymentStatus: "cod_pending" });
    expect(h.checkServiceability).not.toHaveBeenCalled();
  });

  it.each(["prepaid", "cod"] as const)("refuses one that doesn't exist (%s): nothing is written", async (paymentMethod) => {
    h.postal = { status: "not_found" };
    await expect(initCheckout({ ...INPUT, paymentMethod })).rejects.toThrow(/pincode doesn't appear to be valid/);
    expect(orderRow()).toBeUndefined();
  });
});

describe("checkPincodeServiceability", () => {
  it("promises no number of days, and confirms nothing, when Delhivery can't answer", async () => {
    vi.stubEnv("DELHIVERY_API_TOKEN", "test");
    h.checkServiceability.mockResolvedValueOnce({ serviceable: true });
    expect(await checkPincodeServiceability("560001")).toMatchObject({ serviceable: true, etaDays: expect.any(String) });
    h.checkServiceability.mockRejectedValueOnce(new Error("503"));
    expect(await checkPincodeServiceability("560001")).toEqual({ serviceable: false });
    vi.unstubAllEnvs();
  });
});

describe("initCheckout — the total the customer saw", () => {
  it("goes ahead when it matches, and writes that total", async () => {
    await initCheckout({ ...INPUT, expectedTotal: 200000 });
    expect(orderRow()).toMatchObject({ total: 200000, discount: 0 });
  });

  it.each(["prepaid", "cod"] as const)("refuses a different one (%s): nothing is written", async (paymentMethod) => {
    await expect(initCheckout({ ...INPUT, paymentMethod, expectedTotal: 199900 })).rejects.toThrow(
      /check the new total/,
    );
    expect(orderRow()).toBeUndefined();
    expect(h.fake.transactions).toEqual([]);
  });

  it("a page opened before this check existed still works", async () => {
    await initCheckout(INPUT);
    expect(orderRow()).toMatchObject({ total: 200000 });
  });
});

describe("initCheckout — coupons", () => {
  it("prices the coupon on the very bag being sold, for the signed-in customer", async () => {
    await initCheckout({ ...INPUT, couponCode: "welcome", expectedTotal: 180000 });
    expect(h.priced).toEqual([
      { input: { code: "welcome", subtotal: 200000, customerId: "cust-1" }, inTx: false },
    ]);
    expect(orderRow()).toMatchObject({ total: 180000, discount: 20000, couponCode: "WELCOME" });
  });

  it("a refused coupon stops the order and says why", async () => {
    h.coupon = [{ ok: false, message: "Coupon has expired" }];
    await expect(initCheckout({ ...INPUT, couponCode: "welcome" })).rejects.toThrow("Coupon has expired");
    expect(orderRow()).toBeUndefined();
  });

  it("Cash on Delivery asks again inside the transaction, so two orders can't share a one-use coupon", async () => {
    h.coupon = [
      { ok: true, code: "WELCOME", discount: 20000 },
      { ok: false, message: "You've already used this coupon the maximum number of times" },
    ];
    await expect(initCheckout({ ...INPUT, paymentMethod: "cod", couponCode: "welcome" })).rejects.toThrow(
      /already used this coupon/,
    );
    expect(h.priced.map((p) => p.inTx)).toEqual([false, true]);
    expect(h.fake.transactions).toEqual(["rolled back"]);
    expect(orderRow()).toBeUndefined();
  });

  it("someone guessing codes through checkout is stopped", async () => {
    h.rateAllowed = false;
    await expect(initCheckout({ ...INPUT, couponCode: "guess" })).rejects.toThrow(/wait a few minutes/);
    expect(h.priced).toEqual([]);
  });
});

describe("initCheckout — the bag", () => {
  it("COD: refuses if the bag changed between pricing and placing", async () => {
    h.bagInTx = [{ variantId: "v1", quantity: 2 }];
    await expect(initCheckout({ ...INPUT, paymentMethod: "cod" })).rejects.toThrow(/check the new total/);
    expect(orderRow()).toBeUndefined();
  });

  it("COD: a second tap finds the bag already emptied by the first", async () => {
    h.bagInTx = [];
    await expect(initCheckout({ ...INPUT, paymentMethod: "cod" })).rejects.toThrow("Cart is empty");
  });

  it.each([{ productStatus: "archived" }, { productStatus: "draft" }, { isActive: false }])(
    "won't sell something that's off the shop (%o)",
    async (over) => {
      h.variant = { ...h.variant, ...over };
      await expect(initCheckout(INPUT)).rejects.toThrow(/no longer available/);
      expect(h.fake.transactions).toEqual(["rolled back"]);
    },
  );

  it("locks the pieces in one fixed order, whatever order they sit in the bag", async () => {
    h.bag = [{ ...LINE, variantId: "v9" }, { ...LINE, variantId: "v2" }];
    await initCheckout(INPUT);
    const locked = h.fake.queries.filter((q) => q.forUpdate).map((q) => q.where);
    expect(locked).toHaveLength(2);
    expect(locked[0]).toContain("'v2'");
    expect(locked[1]).toContain("'v9'");
  });
});

describe("initCheckout — holds", () => {
  it("gives back this customer's own abandoned tries before reserving again", async () => {
    await initCheckout(INPUT);
    expect(h.order).toEqual(["release own abandoned", "order written", "razorpay"]);
  });

  it.each(["prepaid", "cod"] as const)(
    "%s: says once that an earlier payment may still go through, and orders only if they go on",
    async (paymentMethod) => {
      h.paymentUnderWay = true;
      await expect(initCheckout({ ...INPUT, paymentMethod })).rejects.toThrow(PAYMENT_MAY_STILL_ARRIVE);
      expect(orderRow()).toBeUndefined();
      await initCheckout({ ...INPUT, paymentMethod, orderAnyway: true });
      expect(orderRow()).toBeDefined();
    },
  );

  it("never calls a piece sold out when their own earlier payment may be holding it", async () => {
    h.variant = { ...h.variant, stock: 0 };
    h.paymentUnderWay = true;
    h.stillHolding = true;
    await expect(initCheckout({ ...INPUT, orderAnyway: true })).rejects.toThrow(
      /"Black Aura Dress" may still be set aside for your earlier payment/,
    );
    h.stillHolding = false;
    await expect(initCheckout({ ...INPUT, orderAnyway: true })).rejects.toThrow(/just sold out/);
  });

  it("closing the payment window says whether a payment may still go through", async () => {
    expect(await releaseMyCheckoutHold("AARNA-001500")).toEqual({ paymentUnderWay: false });
    h.paymentUnderWay = true;
    expect(await releaseMyCheckoutHold("AARNA-001500")).toEqual({ paymentUnderWay: true });
  });

  it("a placed Cash on Delivery order is never reported as failed: an admin is told what's missing", async () => {
    h.readBackFails = true;
    await expect(initCheckout({ ...INPUT, paymentMethod: "cod" })).resolves.toMatchObject({
      paymentMethod: "cod",
      orderNumber: "AARNA-001500",
    });
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0].detail).toContain("AARNA-001500");
    expect(h.whatsapps).toBe(1);
  });

  it("if the payment window can't be opened, the pieces go straight back on sale", async () => {
    h.razorpayFails = true;
    await expect(initCheckout(INPUT)).rejects.toThrow(/haven't been charged/);
    expect(h.released).toEqual(["order-1"]);
  });

  it("someone else's stuck hold doesn't stop this order", async () => {
    h.expiredFails = true;
    await expect(initCheckout(INPUT)).resolves.toMatchObject({ orderNumber: "AARNA-001500" });
  });

  it("signed out: nothing happens at all", async () => {
    h.signedIn = false;
    await expect(initCheckout(INPUT)).rejects.toThrow(/sign in/);
    expect(h.fake.queries).toEqual([]);
  });
});
