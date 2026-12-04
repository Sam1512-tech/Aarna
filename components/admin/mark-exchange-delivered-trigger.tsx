"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { markExchangeDeliveredManually } from "@/lib/actions/admin/returns";
import { actionErrorMessage } from "@/lib/action-error";

/**
 * For an exchange whose replacement was recorded by hand (Porter, in person)
 * — the only kind that never reaches "delivered" on its own, because there is
 * no Delhivery waybill for the status webhook or tracking sweep to watch. The
 * admin is the one who knows it arrived, so this closes it out.
 *
 * Collapsed behind a toggle and then a confirm step, same shape as
 * ShipExchangeManuallyTrigger: marking delivered can't be undone from the
 * admin, so it shouldn't be one stray click.
 */
export function MarkExchangeDeliveredTrigger({ returnId }: { returnId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleConfirm() {
    setError(null);
    startTransition(async () => {
      try {
        await markExchangeDeliveredManually(returnId);
        router.refresh();
      } catch (err) {
        setError(actionErrorMessage(err, "Couldn't mark the replacement delivered"));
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
        Replacement arrived?
      </button>
    );
  }

  return (
    <div className="mt-3 rounded-xl border border-cocoa/16 bg-cream px-4 py-4">
      <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
        Mark replacement delivered
      </p>
      <p className="mt-1 text-xs leading-5 text-charcoal/60">
        This replacement was sent outside Delhivery, so nothing tracks it
        automatically. Confirm it reached the customer — the Exchanges page in
        their account will then say it was delivered. This can&apos;t be undone.
      </p>
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={handleConfirm}
          disabled={pending}
          className="inline-flex items-center gap-2 rounded-2xl bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.24em] text-cream shadow-[0_18px_40px_rgba(43,38,35,0.14)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-50"
        >
          {pending ? "Saving…" : "Mark delivered"}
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
    </div>
  );
}
