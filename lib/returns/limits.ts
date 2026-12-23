/**
 * The longest text each `returns` column holds (lib/db/schema.ts). The forms
 * show these limits and the server actions refuse anything longer with a clear
 * message; without that, Postgres rejects the row and the person only sees
 * "Something went wrong".
 */
export const RETURN_REASON_MAX = 200;
export const RAZORPAY_REFUND_ID_MAX = 60;
export const UPI_ID_MAX = 60;
export const COD_REFERENCE_MAX = 120;
export const OUTBOUND_AWB_MAX = 60;
