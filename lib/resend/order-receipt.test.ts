/**
 * The order confirmation email asks for cash only while it is still to be paid.
 * It can be sent again after delivery, when the courier already has the money.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ send: vi.fn(async (_mail: { html: string }) => ({ error: null })) }));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: h.send };
  },
}));

let sendEmail: typeof import("./index").sendEmail;
beforeAll(async () => {
  vi.stubEnv("RESEND_API_KEY", "re_test");
  ({ sendEmail } = await import("./index"));
});
beforeEach(() => h.send.mockClear());

async function receipt(paymentMethod: string, paymentStatus: string) {
  await sendEmail({
    to: "customer@example.com",
    subject: "Order Confirmed",
    templateKey: "order_receipt",
    data: { order: { orderNumber: "AARNA-1", total: 214800, paymentMethod, paymentStatus } },
  });
  return h.send.mock.calls[0][0].html;
}

it("asks for the cash when a COD order is placed", async () => {
  const html = await receipt("cod", "cod_pending");
  expect(html).toContain("AMOUNT DUE ON DELIVERY");
  expect(html).toContain("ready in cash");
  expect(html).not.toContain("TOTAL PAID");
});

it.each([
  ["cod", "paid"],
  ["cod", "partially_refunded"],
  ["prepaid", "paid"],
])("doesn't ask for cash on a %s order that is %s", async (method, status) => {
  const html = await receipt(method, status);
  expect(html).toContain("TOTAL PAID");
  expect(html).not.toContain("AMOUNT DUE ON DELIVERY");
  expect(html).not.toMatch(/ready in cash|cash on delivery/i);
});
