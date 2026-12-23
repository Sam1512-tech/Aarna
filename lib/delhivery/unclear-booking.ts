import { ActionError } from "@/lib/action-error";

/**
 * Delhivery was asked to book a parcel and gave no usable answer: a server
 * error, or the reply got lost. The parcel may exist, and Delhivery books a
 * second one for the same order if asked again.
 */
export class UnclearBookingError extends ActionError {}
