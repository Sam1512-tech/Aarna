// Thin Delhivery REST client.
//
// Delhivery authenticates with a single API token (no email/password login round-trip):
//   Authorization: Token <DELHIVERY_API_TOKEN>
// The token comes from the Delhivery panel → Settings → API once KYC is approved.
//
// Base URLs:
//   Production: https://track.delhivery.com
//   Staging:    https://staging-express.delhivery.com
// Override with DELHIVERY_API_BASE_URL.

import { ActionError } from "@/lib/action-error";
import { UnclearBookingError } from "./unclear-booking";

const DEFAULT_BASE = "https://track.delhivery.com";

function baseUrl(): string {
  return process.env.DELHIVERY_API_BASE_URL?.replace(/\/$/, "") ?? DEFAULT_BASE;
}

function apiToken(): string {
  const token = process.env.DELHIVERY_API_TOKEN;
  if (!token) throw new Error("DELHIVERY_API_TOKEN not set.");
  return token;
}

/** A non-2xx response from Delhivery. Same message as before this class
 *  existed; the status/body are kept separately so shipment creation can turn
 *  a rejection into something an admin can actually read. */
class DelhiveryHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    path: string,
  ) {
    super(`Delhivery ${path} failed: ${status} ${body}`);
    this.name = "DelhiveryHttpError";
  }
}

/**
 * No call may outlast this. Booking makes two in a row, which must be over
 * before SHIPMENT_CLAIM_MINUTES, when an admin can say "it isn't there" and book
 * again (lib/orders/shipping-rules.ts).
 */
const ANSWER_WITHIN_MS = 45_000;

async function delhiveryFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl()}${path}`, {
    signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    ...init,
    headers: {
      Authorization: `Token ${apiToken()}`,
      Accept: "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new DelhiveryHttpError(res.status, await res.text(), path);
  }
  return res.json() as Promise<T>;
}

/**
 * Production strips the message off every plain Error thrown from a server
 * action (see lib/action-error.ts), so when Delhivery refused a shipment the
 * admin only ever saw "Couldn't create shipment" — with no way to tell a bad
 * address from an expired token — and the real reason existed only in logs
 * that Vercel's Hobby plan keeps for an hour. This turns a Delhivery HTTP
 * failure into an ActionError whose text is safe to show an admin.
 *
 * Anything that isn't a Delhivery HTTP error (a missing env var, a network
 * failure) is returned untouched and stays masked, as before.
 */
function toAdminFacingError(what: string, err: unknown): unknown {
  if (!(err instanceof DelhiveryHttpError)) return err;
  // 5xx bodies are whole HTML error pages — not worth showing.
  if (err.status >= 500) {
    return new ActionError(
      `${what}: Delhivery is having trouble right now (HTTP ${err.status}) — try again in a minute.`,
    );
  }
  const detail = err.body.replace(/\s+/g, " ").trim().slice(0, 300);
  return new ActionError(
    `${what}: Delhivery returned HTTP ${err.status}${detail ? ` — ${detail}` : ""}`,
  );
}

// ── Consignee text cleanup ─────────────────────────────────────────────────

/** Trims and collapses runs of whitespace. Checkout stores whatever the
 *  customer (or their browser's autofill) typed — trailing spaces and double
 *  spaces were present in real addresses. */
export function cleanConsigneeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Cleans the city sent to Delhivery. Browser autofill and India Post's own
 * district names produce values like "BENGALURU URBAN" / "Bengaluru Rural" —
 * a revenue-district qualifier, not a city — while the recent orders that
 * shipped fine all carried a plain city ("Bangalore", "Bengaluru", "Mysore").
 * Delhivery's own pincode master lists 560058 under the city "Bangalore" and
 * serviceability is keyed on the pincode, so the qualifier adds nothing.
 * This is a best-effort normalisation: if Delhivery still rejects a shipment,
 * the reason now reaches the admin (see toAdminFacingError).
 */
export function cleanConsigneeCity(value: string): string {
  const cleaned = cleanConsigneeText(value);
  const withoutQualifier = cleaned.replace(/\s+(urban|rural)$/i, "");
  // Never reduce a value to nothing ("Urban" alone is a real, if rare, name).
  return withoutQualifier || cleaned;
}

// ── Pincode serviceability ─────────────────────────────────────────────────

export interface ServiceabilityResult {
  serviceable: boolean; // prepaid serviceable
  prepaid: boolean;
  // Independent from prepaid serviceability — a pincode can be prepaid-only,
  // so this must be checked separately before ever offering COD there.
  codServiceable: boolean;
  pickup: boolean;
  /** Delhivery has this pincode under an embargo — see isEmbargoed. When true,
   *  `serviceable`, `prepaid` and `codServiceable` are all false regardless of
   *  what Delhivery's own Y/N flags say. */
  embargo: boolean;
  district?: string;
  stateCode?: string;
}

/** The part of Delhivery's pincode answer we read. */
export interface DelhiveryPostalCode {
  pin: number;
  pre_paid: string; // "Y" | "N"
  cod: string;
  pickup: string;
  /** Free text. Empty for a normal pincode; "Embargo" while Delhivery has
   *  temporarily stopped serving it. */
  remarks?: string | null;
  district?: string;
  state_code?: string;
}

interface PinResponse {
  delivery_codes: Array<{ postal_code: DelhiveryPostalCode }>;
}

/**
 * True when Delhivery has put a pincode under an embargo — a temporary stop on
 * serving it. The pincode lookup does NOT reflect this in its Y/N flags: on
 * Dec 21, 2026, 571104 came back `pre_paid: "Y"`, `cod: "Y"`, `pickup: "Y"`
 * with `remarks: "Embargo"`, so checkout happily took a COD order for it, and
 * then every shipment attempt was rejected with "571104 is non serviceable
 * pincode" (order AARNA-001470). The remark is the only place the embargo shows.
 *
 * Only the "embargo" remark counts: across all 125 distinct pincodes in our
 * order history that day, 123 had an empty remark and exactly one (571104) had
 * "Embargo", so this rule blocks nothing that had ever shipped fine. Any other
 * non-empty remark is deliberately NOT treated as a block — we don't know what
 * it means, and blocking customers on a guess is worse than letting the shipment
 * attempt report it.
 */
export function isEmbargoed(remarks: string | null | undefined): boolean {
  return typeof remarks === "string" && /embargo/i.test(remarks);
}

/** Turns Delhivery's record for one pincode into our answer. Pure, so the
 *  embargo rule is tested against real response shapes. */
export function readServiceability(pc: DelhiveryPostalCode): ServiceabilityResult {
  const embargo = isEmbargoed(pc.remarks);
  return {
    serviceable: pc.pre_paid === "Y" && !embargo,
    prepaid: pc.pre_paid === "Y" && !embargo,
    codServiceable: pc.cod === "Y" && !embargo,
    pickup: pc.pickup === "Y",
    embargo,
    district: pc.district,
    stateCode: pc.state_code,
  };
}

export async function checkServiceability(
  pincode: string,
): Promise<ServiceabilityResult> {
  const data = await delhiveryFetch<PinResponse>(
    `/c/api/pin-codes/json/?filter_codes=${encodeURIComponent(pincode)}`,
  );
  const pc = data.delivery_codes?.[0]?.postal_code;
  if (!pc) {
    return {
      serviceable: false,
      prepaid: false,
      codServiceable: false,
      pickup: false,
      embargo: false,
    };
  }
  return readServiceability(pc);
}

// ── Waybill (AWB) allocation ───────────────────────────────────────────────

export async function fetchWaybill(): Promise<string> {
  // Returns a single fresh waybill number to attach to a shipment.
  const data = await delhiveryFetch<{ waybill?: string } | string>(
    `/waybill/api/bulk/json/?count=1`,
  ).catch((err) => {
    throw toAdminFacingError("Couldn't get a waybill number", err);
  });
  // Delhivery returns either a bare quoted string or { waybill }.
  if (typeof data === "string") return data.replace(/"/g, "");
  if (data.waybill) return data.waybill;
  throw new Error("Delhivery waybill allocation returned no waybill");
}

// ── Create forward shipment (manifest) ─────────────────────────────────────

export interface CreateShipmentInput {
  orderNumber: string;
  waybill?: string;
  name: string;
  address: string;
  pincode: string;
  city: string;
  state: string;
  phone: string;
  totalAmount: number; // in rupees
  weightGrams: number;
  /** Defaults to "Prepaid" for callers that don't pass it (createExchangeShipment
   *  always passes "Prepaid" explicitly — a replacement swap never itself
   *  collects cash, regardless of the original order's payment method). */
  paymentMode?: "Prepaid" | "COD";
  /** Rupees — required when paymentMode is "COD", the amount the courier
   *  collects at the door. Ignored for "Prepaid". */
  codAmount?: number;
}

/**
 * What the admin is told when Delhivery rejects a shipment. Delhivery's own
 * wording for a pincode it won't serve is "Crashing while saving package due
 * to exception '571104 is non serviceable pincode'. Package might have been
 * partially saved." — accurate, but it reads like a crash, hides that it's a
 * pincode problem rather than a fault on our side, and says nothing about what
 * to do next. That one case gets a plain explanation; every other reason is
 * passed through exactly as Delhivery wrote it.
 *
 * Wording points at "Shipped a different way?", the button on both the order
 * page and the exchanges page for sending it by another courier.
 */
export function explainShipmentRejection(reason: string, pincode: string): string {
  if (/non[\s-]?serviceable/i.test(reason)) {
    return `Delhivery can't ship to pincode ${pincode} right now — it has that pincode marked non-serviceable (usually a temporary embargo). Try again later, or use "Shipped a different way?" to send it by another courier.`;
  }
  return `Delhivery rejected this shipment: ${reason}`;
}

export async function createShipment(
  input: CreateShipmentInput,
): Promise<{ waybill: string }> {
  const pickupName = process.env.DELHIVERY_PICKUP_NAME;
  if (!pickupName) throw new Error("DELHIVERY_PICKUP_NAME not set.");

  const paymentMode = input.paymentMode ?? "Prepaid";

  // Delhivery's create endpoint is form-encoded: `format=json&data=<JSON>`.
  const payload = {
    pickup_location: { name: pickupName },
    shipments: [
      {
        name: cleanConsigneeText(input.name),
        order: input.orderNumber,
        waybill: input.waybill ?? "",
        add: cleanConsigneeText(input.address),
        pin: input.pincode,
        city: cleanConsigneeCity(input.city),
        state: cleanConsigneeText(input.state),
        country: "India",
        phone: input.phone,
        payment_mode: paymentMode,
        total_amount: input.totalAmount,
        weight: input.weightGrams,
        ...(paymentMode === "COD" ? { cod_amount: input.codAmount } : {}),
        // TODO(backend): add per-item HSN/product lines once the warehouse is live.
      },
    ],
  };

  const body = new URLSearchParams({
    format: "json",
    data: JSON.stringify(payload),
  });

  // Delhivery's bulk create endpoint can return HTTP 200 while still
  // reporting a per-shipment failure inside the response body (bad pincode,
  // serviceability issue, etc.) — an HTTP-level success here does NOT mean
  // the shipment was actually accepted. Checking only `pkg.waybill`'s
  // presence isn't enough either: confirmed live (Aug 12, investigating the
  // reverse-pickup path below) that Delhivery ECHOES BACK a `waybill` field
  // even on a genuine per-shipment failure (`status: "Fail"`,
  // `success: false`) — that exact response shape is what let
  // requestReversePickup silently save 5 real, completely fake AWBs before
  // this was caught. This forward path uses the identical response shape
  // and the identical `!pkg?.waybill`-only check, so it's exposed to the
  // same risk even though no failure has surfaced here yet in practice —
  // hardened defensively rather than waiting for it to actually happen on
  // a real order.
  const result = await delhiveryFetch<{
    success?: boolean;
    rmk?: string;
    packages?: Array<{ waybill?: string; status?: string; remarks?: string[] }>;
  }>(`/api/cmu/create.json`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  }).catch((err) => {
    if (err instanceof DelhiveryHttpError && err.status < 500) {
      throw toAdminFacingError("Delhivery didn't accept the shipment", err);
    }
    console.error(`[delhivery] no clear answer for ${input.orderNumber}:`, err);
    throw new UnclearBookingError(
      `Delhivery didn't give a clear answer, so this parcel may already be booked. Look for order ${input.orderNumber}${input.waybill ? ` (AWB ${input.waybill})` : ""} in Delhivery's panel. If it's there, use that AWB. If it isn't, the shipment can be created again.`,
    );
  });

  const pkg = result.packages?.[0];
  const failed =
    !pkg?.waybill ||
    result.success === false ||
    (typeof pkg.status === "string" && pkg.status.toLowerCase() === "fail");
  if (failed) {
    const reason =
      pkg?.remarks?.join(", ") || result.rmk || "no waybill returned";
    // The raw reason always goes to the logs, whatever the admin is shown.
    console.error(
      `[delhivery] shipment for ${input.orderNumber} rejected: ${reason}`,
    );
    // Delhivery's own validation text (e.g. a bad pincode or address) — an
    // ActionError so the admin sees it instead of a masked generic failure.
    throw new ActionError(explainShipmentRejection(reason, input.pincode));
  }

  // `failed` (including the `!pkg?.waybill` check) already threw above, so
  // pkg.waybill is a real string here — the assertion is just TS not
  // following the narrowing through a separately-computed boolean.
  return { waybill: pkg.waybill! };
}

// ── Tracking ───────────────────────────────────────────────────────────────

export async function trackShipment(waybill: string) {
  return delhiveryFetch(
    `/api/v1/packages/json/?waybill=${encodeURIComponent(waybill)}`,
  );
}

// ── Reverse pickup (returns) ────────────────────────────────────────────────

// Registered studio address — same one on every GST invoice
// (lib/invoice/template.tsx). Reverse pickups return here regardless of
// which customer address the item ships from, so it's fine to inline
// rather than plumb through another env var.
const RETURN_TO = {
  name: "Aarna Label",
  address: "No. 3571, 1st H Cross, Behind Girinagar Police Station, Giri Nagar",
  city: "Bengaluru",
  state: "Karnataka",
  pincode: "560085",
  phone: "7975639485",
};

export interface ReversePickupInput {
  orderNumber: string;
  waybill?: string;
  customerName: string;
  customerAddress: string;
  customerPincode: string;
  customerCity: string;
  customerState: string;
  customerPhone: string;
}

/**
 * Books a reverse pickup (RVP) — a courier collects the item FROM the
 * customer and delivers it back TO the studio. Same /api/cmu/create.json
 * endpoint as an outbound shipment, but with the roles reversed: `add`/
 * `pin`/`city`/`state`/`phone` describe where the courier picks up FROM
 * (the customer), and `return_*` describes where it's going TO (the
 * studio) — that's what tells Delhivery this is a return, not a delivery.
 *
 * Confirmed live (Aug 12) against a real, currently-rejected pickup for a
 * real order: Delhivery's /api/cmu/create.json ECHOES BACK a `waybill`
 * field even when the package genuinely failed (`status: "Fail"`,
 * `success: false`, a real rejection in `remarks`) — including when no
 * waybill was even submitted in the request. A truthy `pkg.waybill` alone
 * is NOT proof of success; every reverse pickup this function ever booked
 * before this fix (5 real returns, going back to Jul 30) turned out to be
 * fake — Delhivery's own tracking API has never heard of any of those
 * AWBs. `status`/`success` must be checked, not just waybill presence —
 * the same class of bug createShipment's own comment already flags for the
 * forward-shipment path.
 */
export async function requestReversePickup(input: ReversePickupInput) {
  const pickupName = process.env.DELHIVERY_PICKUP_NAME;
  if (!pickupName) throw new Error("DELHIVERY_PICKUP_NAME not set.");

  const waybill = input.waybill ?? (await fetchWaybill());

  const payload = {
    pickup_location: { name: pickupName },
    shipments: [
      {
        name: input.customerName,
        order: `${input.orderNumber}-RVP`,
        waybill,
        add: input.customerAddress,
        pin: input.customerPincode,
        city: input.customerCity,
        state: input.customerState,
        country: "India",
        phone: input.customerPhone,
        payment_mode: "Pickup",
        shipment_type: "Return",
        return_add: RETURN_TO.address,
        return_pin: RETURN_TO.pincode,
        return_city: RETURN_TO.city,
        return_state: RETURN_TO.state,
        return_country: "India",
        return_phone: RETURN_TO.phone,
        return_name: RETURN_TO.name,
      },
    ],
  };

  const body = new URLSearchParams({
    format: "json",
    data: JSON.stringify(payload),
  });

  const result = await delhiveryFetch<{
    success?: boolean;
    rmk?: string;
    packages?: Array<{ waybill?: string; status?: string; remarks?: string[] }>;
  }>(`/api/cmu/create.json`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  // Checked against the confirmed failure signal (status "Fail", top-level
  // success:false) rather than requiring an exact success string — the
  // live-observed failure response is what's proven, and rejecting on a
  // known-bad signal is safer than assuming the exact spelling of a
  // known-good one and risking false negatives on a genuine success.
  const pkg = result.packages?.[0];
  const failed =
    !pkg?.waybill ||
    result.success === false ||
    (typeof pkg.status === "string" && pkg.status.toLowerCase() === "fail");
  if (failed) {
    throw new Error(
      `Delhivery reverse pickup failed: ${
        pkg?.remarks?.join(", ") || result.rmk || "no waybill returned"
      }`,
    );
  }

  return { waybill: pkg.waybill };
}

// ── Status mapping (used by the webhook) ────────────────────────────────────

export type FulfillmentStatus =
  | "pending"
  | "processing"
  | "shipped"
  | "out_for_delivery"
  | "delivered"
  | "cancelled"
  | "returned";

/**
 * Maps a Delhivery scan status to our internal fulfillment status.
 * Delhivery's webhook sends Shipment.Status.Status (human label) and
 * Shipment.Status.StatusType (short code: UD/DL/RT/...). Returns null when the
 * status doesn't map to a meaningful change (so we leave the order untouched).
 */
export function mapDelhiveryStatus(
  status: string,
  statusType?: string,
): FulfillmentStatus | null {
  const s = status.toLowerCase();
  // RTO/returned-to-origin must be checked BEFORE the generic "delivered"
  // check. A completed RTO's own status text can legitimately contain the
  // word "delivered" (couriers commonly phrase it "Delivered to Consignor"
  // — the parcel was delivered, just back to the warehouse, not the
  // customer) — checking "delivered" first would misclassify that as a
  // customer delivery: the 3-day return window would start on a parcel the
  // customer never received, they'd get a false "your order arrived"
  // WhatsApp, and the RTO-inspection admin alert below would never fire.
  if (
    statusType === "RT" ||
    s.includes("rto") ||
    s.includes("returned") ||
    s.includes("consignor")
  )
    return "returned";
  if (statusType === "DL" || s.includes("delivered")) return "delivered";
  if (s.includes("out for delivery") || s.includes("dispatched"))
    return "out_for_delivery";
  if (s.includes("cancel")) return "cancelled";
  if (
    statusType === "UD" ||
    s.includes("transit") ||
    s.includes("manifested") ||
    s.includes("picked")
  )
    return "shipped";
  return null;
}
