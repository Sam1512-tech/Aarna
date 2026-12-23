import { describe, expect, it } from "vitest";
import { isCalledOff, refundNote } from "./called-off";

const note = (paymentStatus: string, paymentMethod = "prepaid") =>
  refundNote({ paymentMethod, paymentStatus, total: 214800 });

describe("refundNote", () => {
  it("asks for the refund, with the amount, while a paid order hasn't been refunded", () => {
    expect(note("paid")).toEqual({
      due: true,
      text: "₹2,148 was paid and still has to be refunded in Razorpay.",
    });
  });

  it("sends money that was collected in cash back by UPI, not through Razorpay", () => {
    expect(note("paid", "cod").text).toBe("₹2,148 was paid and still has to be refunded by UPI.");
  });

  it.each(["refunded", "partially_refunded", "pending", "failed"])("asks for nothing when it is %s", (status) => {
    expect(note(status).due).toBe(false);
  });

  it("says there is nothing to refund when COD cash was never collected", () => {
    expect(note("cod_pending", "cod")).toMatchObject({ due: false });
    expect(note("cod_pending", "cod").text).toContain("nothing to refund");
  });
});

it("an order is called off when it is cancelled or came back", () => {
  expect((["cancelled", "returned"] as const).every(isCalledOff)).toBe(true);
  expect((["pending", "processing", "shipped", "out_for_delivery", "delivered"] as const).some(isCalledOff)).toBe(false);
});
