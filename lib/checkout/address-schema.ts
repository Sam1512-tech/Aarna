import { z } from "zod";
import { normalizeIndianMobile } from "@/lib/auth/phone-format";

/**
 * Server-side validation of the shipping address collected at checkout.
 *
 * The storefront checkout form (components/storefront/checkout-view.tsx) only
 * checks that the required fields have something in them — its format checks
 * were removed on purpose (#293), so THIS schema is the real safety net, run
 * inside initCheckout before anything is charged or reserved.
 *
 * It guarantees the fields downstream code depends on are present and
 * non-empty before they reach isInterStateOrder/calculateOrderGst
 * (lib/invoice/generate.ts), which throw on a missing `state`. An
 * unvalidated/malformed address (a hand-crafted request, or a legacy row from
 * before validation existed) previously reached buildInvoiceData unchecked and
 * crashed invoice generation on the payment.captured webhook and on admin
 * invoice reprint/batch-print.
 *
 * The phone must be a real Indian mobile (the courier calls it, and a COD
 * delivery needs it); it is stored as the bare 10 digits (see
 * withNormalizedPhone) so "+91 98765 43210" and "9876543210" are one number.
 * It is deliberately NOT policing names or street text — typos there are the
 * customer's to fix, and a stricter rule would block real orders.
 */
export const shippingAddressSchema = z.object({
  fullName: z.string().trim().min(1, "Full name is required").max(100),
  phone: z
    .string()
    .trim()
    .min(1, "Phone number is required")
    .max(20)
    .refine((value) => normalizeIndianMobile(value) !== null, "Enter a valid 10-digit Indian mobile number"),
  line1: z.string().trim().min(1, "Address line 1 is required").max(200),
  line2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(1, "City is required").max(100),
  state: z.string().trim().min(1, "State is required").max(60),
  pincode: z.string().trim().regex(/^\d{6}$/, "A 6-digit PIN code is required"),
});

/**
 * The address with its phone number as the bare 10 digits ("+91 98765 43210" →
 * "9876543210"), which is what the courier, WhatsApp and the invoice expect.
 * A phone that isn't a valid mobile is left untouched — validation (above) is
 * what rejects it, this only tidies a number that passed.
 */
export function withNormalizedPhone<T extends { phone: string }>(address: T): T {
  const national = normalizeIndianMobile(address.phone);
  return national ? { ...address, phone: national } : address;
}
