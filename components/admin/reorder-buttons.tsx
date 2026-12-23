"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { actionErrorMessage } from "@/lib/action-error";
import { moveInOrder, type SortedItem } from "@/lib/admin/sort-order";

/**
 * Up/down arrows that move a row past its neighbour and call a reorder action
 * ({id, sortOrder}[]) — the same shape reorderCategories, reorderBanners, etc.
 * already take. `items` is the full list in its current displayed order, not
 * just the current row: every row is renumbered on a move.
 */
export function ReorderButtons({
  items,
  id,
  action,
}: {
  items: { id: string }[];
  id: string;
  action: (items: SortedItem[]) => Promise<unknown>;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const index = items.findIndex((i) => i.id === id);

  function moveTo(otherIndex: number) {
    if (pending || index === -1 || otherIndex < 0 || otherIndex >= items.length) {
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
        await action(moveInOrder(items.map((i) => i.id), index, otherIndex));
        router.refresh();
      } catch (err) {
        setError(actionErrorMessage(err, "Couldn't move"));
      }
    });
  }

  return (
    <div className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={() => moveTo(index - 1)}
        disabled={pending || index <= 0}
        aria-label="Move up"
        className="flex h-9 w-9 items-center justify-center rounded-full border border-cocoa/20 bg-cream text-cocoa transition duration-300 hover:border-cocoa disabled:cursor-not-allowed disabled:opacity-30"
      >
        <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={() => moveTo(index + 1)}
        disabled={pending || index === -1 || index >= items.length - 1}
        aria-label="Move down"
        className="flex h-9 w-9 items-center justify-center rounded-full border border-cocoa/20 bg-cream text-cocoa transition duration-300 hover:border-cocoa disabled:cursor-not-allowed disabled:opacity-30"
      >
        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {error ? <p className="max-w-40 text-[10px] text-burnt-red">{error}</p> : null}
    </div>
  );
}
