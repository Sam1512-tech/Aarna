/**
 * Said when the customer has an unpaid order whose payment may still go through:
 * a UPI request approved after closing the window counts. Shared by the server,
 * which refuses once, and the checkout page, which recognises it and lets the
 * next press through.
 */
export const PAYMENT_MAY_STILL_ARRIVE =
  "Your last payment may still go through. If you approved it, in your UPI app for example, please don't pay again: your order will show in your account in a few minutes. If you didn't, press the button again to continue.";
