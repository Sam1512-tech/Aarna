/**
 * Said when the customer has an unpaid order whose payment may still go through:
 * a UPI request approved after closing the window counts. Shared by the server,
 * which refuses once, and the checkout page, which recognises it and lets the
 * next press through.
 */
export const PAYMENT_MAY_STILL_ARRIVE =
  "Your last payment may still go through. If you approved it, in your UPI app for example, please don't pay again: your order will show in your account in a few minutes. If you didn't, press the button again to continue.";

/** Said instead of "sold out" when it's probably their own first try that holds the piece. */
export const maybeHeldForYou = (productTitle: string) =>
  `"${productTitle}" may still be set aside for your earlier payment. If that payment doesn't go through, you can order it again within 20 minutes.`;
