/** What a customer reads about their request, rendered from the real component. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({}),
  usePathname: () => "/account/returns",
}));
vi.mock("@/components/storefront/return-exchange-modal", () => ({ ReturnExchangeModal: () => null }));

import { AccountReturnsView, type ReturnRow } from "./account-returns-view";

function read(over: Partial<ReturnRow>) {
  const row: ReturnRow = {
    id: "ret-1",
    orderNumber: "AARNA-000123",
    productTitle: "Aura Dress",
    variantLabel: "M",
    quantity: 1,
    reason: "Too loose",
    type: "return",
    status: "requested",
    refundAmount: 90100,
    returnShippingFee: 9900,
    createdAt: new Date("2026-12-20T09:00:00Z"),
    outboundAwb: null,
    reversePickupAwb: null,
    paymentMethod: "prepaid",
    ...over,
  };
  return renderToStaticMarkup(
    createElement(AccountReturnsView, { returns: [row], eligibleItems: [] }),
  )
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
}

describe("a rejected request", () => {
  it("gives the reason and the note, and promises no refund", () => {
    const text = read({ status: "rejected", rejectionReason: "window_expired", adminNote: "Raised on day 9" });
    expect(text).toContain("Outside the 3-day window");
    expect(text).toContain("Raised on day 9");
    expect(text).not.toContain("Refund ₹");
  });

  it("never shows the admin's own label for 'other'", () => {
    const text = read({ status: "rejected", rejectionReason: "other", adminNote: "The tag was cut off" });
    expect(text).toContain("The tag was cut off");
    expect(text).not.toContain("add a note");
  });
});

describe("an exchange that failed inspection", () => {
  const failed = { type: "exchange", status: "refunded", qcOutcome: "fail", adminNote: "Marks on the collar" } as const;

  it("says so and why, and never that a replacement is coming", () => {
    const text = read({ ...failed, refundAmount: 0, returnShippingFee: 0 });
    expect(text).toContain("didn't pass our quality check");
    expect(text).toContain("Marks on the collar");
    expect(text).not.toMatch(/replacement|swap|refund/i);
  });

  it("shows a part refund when there is one", () => {
    const text = read({ ...failed, refundAmount: 50000, returnShippingFee: 0 });
    expect(text).toContain("Refund ₹500");
    expect(text).toContain("refunded to your original payment method");
  });

  it("says a Cash on Delivery refund is still to be sent", () => {
    const text = read({
      ...failed, status: "refund_pending", paymentMethod: "cod", refundAmount: 50000, returnShippingFee: 0,
    });
    expect(text).toContain("₹500 refund will be sent via UPI");
  });
});

describe("a return whose refund was corrected by hand, with no note for the customer", () => {
  it("shows the refund without claiming the piece was bad", () => {
    const text = read({ status: "refunded", qcOutcome: "fail", refundAmount: 199900, returnShippingFee: 0, adminNote: null });
    expect(text).toContain("Refund ₹1,999");
    expect(text).not.toContain("quality check");
  });
});

describe("when the list couldn't be read", () => {
  it("says so instead of claiming there are none", () => {
    const html = renderToStaticMarkup(
      createElement(AccountReturnsView, { returns: [], eligibleItems: [], loadFailed: true }),
    );
    expect(html).toContain("load");
    expect(html).not.toContain("No requests yet");
  });
});

describe("everything else reads as before", () => {
  it("dates are Indian dates", () => {
    // 11 PM on the 19th in UTC is already the 20th in India
    expect(read({ createdAt: new Date("2026-12-19T23:00:00Z") })).toContain("20 Dec 2026");
  });

  it("a passed exchange is being prepared", () => {
    const text = read({ type: "exchange", status: "refunded", qcOutcome: "pass", refundAmount: 0, returnShippingFee: 0 });
    expect(text).toContain("Your replacement is being prepared");
    expect(text).not.toContain("quality check");
  });

  it("an open exchange doesn't show the most it could refund", () => {
    expect(read({ type: "exchange", refundAmount: 100000, returnShippingFee: 0 })).not.toContain("Refund ₹");
  });

  it("a return shows the refund and the fee taken off it", () => {
    const text = read({});
    expect(text).toContain("Refund ₹901");
    expect(text).toContain("after ₹99 return shipping");
  });
});
