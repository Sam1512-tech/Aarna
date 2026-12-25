"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { undoExchangePass } from "@/lib/actions/admin/returns";
import { actionErrorMessage } from "@/lib/action-error";

/**
 * For an approved swap whose replacement isn't going out after all. Its stock
 * has been held since the inspection passed, and nothing else gives it back.
 *
 * Collapsed behind a toggle and then a confirm step, same shape as
 * MarkExchangeDeliveredTrigger, so it isn't one stray click next to the ship
 * buttons.
 */
export function UndoExchangePassTrigger({ returnId }: { returnId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleConfirm() {
    setError(null);
    startTransition(async () => {
      try {
        await undoExchangePass(returnId);
        router.refresh();
      } catch (err) {
        setError(actionErrorMessage(err, "Couldn't undo the approval"));
      }
    });
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="soft-link mt-2 block text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55 hover:text-cocoa"
      >
        Replacement not going out?
      </button>
    );
  }

  return (
    <div className="mt-3 rounded-xl border border-cocoa/16 bg-cream px-4 py-4">
      <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-charcoal/55">
        Undo the approval
      </p>
      <p className="mt-1 text-xs leading-5 text-charcoal/60">
        The replacement goes back on sale and this request goes back to
        received. Then pass it again, or fail it to give a refund. Only if no
        replacement was sent: if you tried to book one, check Delhivery&apos;s
        panel first. The customer isn&apos;t messaged and no money moves.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={handleConfirm}
          disabled={pending}
          className="inline-flex items-center gap-2 whitespace-nowrap rounded-2xl bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.24em] text-cream shadow-[0_18px_40px_rgba(43,38,35,0.14)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-50"
        >
          {pending ? "Saving…" : "Undo approval"}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          disabled={pending}
          className="whitespace-nowrap text-[11px] font-medium uppercase tracking-[0.16em] text-charcoal/55 hover:text-cocoa disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
      {error ? <p className="mt-2 text-xs text-burnt-red">{error}</p> : null}
    </div>
  );
}
