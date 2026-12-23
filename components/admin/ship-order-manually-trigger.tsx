"use client";

import { useState, useTransition } from "react";
import { markOrderShippedManually } from "@/lib/actions/admin/orders";
import { actionErrorMessage } from "@/lib/action-error";

/**
 * Sits alongside the Create-shipment/Attach-AWB controls for the same "paid,
 * unshipped order" moment — for an order that already went out through
 * something other than Delhivery (a local courier like Porter for an
 * in-city order, or handed over in person) and just needs recording, not
 * booking. Mirrors ShipExchangeManuallyTrigger's exact shape; unlike that
 * one, this doesn't touch stock — a forward order's stock was already
 * decremented at checkout, not at shipment time.
 *
 * The page it sits on keeps its own copy of the order, so it's told what was
 * saved (`onRecorded`), or that its copy may be out of date (`onRefused`).
 */
export function ShipOrderManuallyTrigger({
  orderId,
  onRecorded,
  onRefused,
}: {
  orderId: string;
  onRecorded: (order: Awaited<ReturnType<typeof markOrderShippedManually>>) => void;
  onRefused: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [carrier, setCarrier] = useState("");
  const [trackingReference, setTrackingReference] = useState("");
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      try {
        const updated = await markOrderShippedManually(orderId, {
          carrier,
          trackingReference: trackingReference.trim() || undefined,
        });
        onRecorded(updated);
      } catch (err) {
        const reason = actionErrorMessage(err, "");
        setError(reason || "Couldn't record the shipment");
        if (reason) onRefused();
      }
    });
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="soft-link mt-2 text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55 hover:text-cocoa"
      >
        Shipped a different way?
      </button>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="mt-3 rounded-xl border border-cocoa/16 bg-cream px-4 py-4"
    >
      <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
        Record a manual shipment
      </p>
      <p className="mt-1 text-xs leading-5 text-charcoal/60">
        For an order already sent outside Delhivery — a local courier for an
        in-city order, or handed over in person. This only records it; it
        doesn&apos;t book anything.
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <input
          type="text"
          value={carrier}
          onChange={(e) => setCarrier(e.target.value)}
          placeholder="Carrier / method (e.g. Porter)"
          required
          className="rounded-lg border border-cocoa/20 bg-cream px-3 py-2 text-sm text-charcoal placeholder:text-charcoal/40 focus:border-cocoa focus:outline-none"
        />
        <input
          type="text"
          value={trackingReference}
          onChange={(e) => setTrackingReference(e.target.value)}
          placeholder="Tracking reference (optional)"
          className="rounded-lg border border-cocoa/20 bg-cream px-3 py-2 text-sm text-charcoal placeholder:text-charcoal/40 focus:border-cocoa focus:outline-none"
        />
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="inline-flex items-center gap-2 rounded-2xl bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.24em] text-cream shadow-[0_18px_40px_rgba(43,38,35,0.14)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-50"
        >
          {pending ? "Recording…" : "Record shipment"}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          disabled={pending}
          className="text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55 hover:text-cocoa disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
      {error ? <p className="mt-2 text-xs text-burnt-red">{error}</p> : null}
    </form>
  );
}
