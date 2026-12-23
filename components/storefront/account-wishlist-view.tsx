"use client";

import Image from "next/image";
import Link from "next/link";
import { Heart, ShoppingBag, X } from "lucide-react";
import { useEffect, useRef, useState, useTransition } from "react";
import { addToCart } from "@/lib/actions/cart";
import { getWishlist, removeFromWishlist } from "@/lib/actions/account";
import { actionErrorMessage } from "@/lib/action-error";
import { optimizedImageUrl } from "@/lib/media";
import { toWishlistRow, type WishlistRow } from "@/lib/wishlist";
import { useCartCount } from "@/store/cart-count";
import { formatINR } from "@/lib/utils";

// Matches the threshold PDP and cart already use (product-detail-view.tsx,
// cart-view.tsx) — same honest silent/low/out convention everywhere.
const LOW_STOCK_THRESHOLD = 3;

interface AccountWishlistViewProps {
  items: WishlistRow[];
}

export function AccountWishlistView({ items: initial }: AccountWishlistViewProps) {
  const [items, setItems] = useState<WishlistRow[]>(initial);
  // Pieces with a request running, and pieces just moved that are fading out.
  // Sets, because a second piece can be tapped while the first is still going.
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [movedIds, setMovedIds] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  // Goes up each time the shopper changes the list, so a re-read that started
  // before the change can't bring a removed piece back.
  const changes = useRef(0);

  // Re-read the list whenever this page appears: pressing Back brings it back
  // exactly as it was first loaded, moved and removed pieces included.
  useEffect(() => {
    const startedAt = changes.current;
    getWishlist().then(
      (rows) => {
        if (changes.current === startedAt) setItems(rows.map(toWishlistRow));
      },
      () => {}, // offline or signed out: keep what's on screen
    );
    return () => {
      changes.current += 1;
    };
  }, []);

  function setBusy(variantId: string, busy: boolean) {
    setBusyIds((ids) => withId(ids, variantId, busy));
  }

  function remove(variantId: string) {
    changes.current += 1;
    setBusy(variantId, true);
    setError(null);
    startTransition(async () => {
      try {
        await removeFromWishlist(variantId);
        setItems((rows) => rows.filter((r) => r.variantId !== variantId));
      } catch {
        setError("Couldn't remove item");
      } finally {
        setBusy(variantId, false);
      }
    });
  }

  function moveToBag(row: WishlistRow) {
    if (row.stock <= 0) return;
    changes.current += 1;
    setBusy(row.variantId, true);
    setError(null);
    startTransition(async () => {
      let inBag = false;
      try {
        const next = await addToCart(row.variantId, 1);
        inBag = true;
        useCartCount.getState().set(next.itemCount);
        await removeFromWishlist(row.variantId);
        setMovedIds((ids) => withId(ids, row.variantId, true));
        window.setTimeout(() => {
          setItems((rows) => rows.filter((r) => r.variantId !== row.variantId));
          setMovedIds((ids) => withId(ids, row.variantId, false));
        }, 900);
      } catch (err) {
        setError(
          inBag
            ? "Added to your bag, but it's still on your wishlist"
            : actionErrorMessage(err, "Couldn't move to bag"),
        );
      } finally {
        setBusy(row.variantId, false);
      }
    });
  }

  if (items.length === 0) {
    return <WishlistEmpty />;
  }

  return (
    <div>
      <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
        Wishlist · {items.length}
      </p>
      {error ? (
        <p className="mt-3 text-xs text-burnt-red">{error}</p>
      ) : null}
      <ul className="mt-5 grid gap-4 sm:grid-cols-2">
        {items.map((row) => {
          const moving = movedIds.has(row.variantId);
          // Still locked while it fades out, or a second tap adds it twice.
          const busy = moving || busyIds.has(row.variantId);
          return (
            <li
              key={row.variantId}
              className={`flex gap-4 rounded-2xl border border-cocoa/12 bg-cream p-3.5 shadow-[0_10px_28px_rgba(43,38,35,0.04)] transition duration-500 ${
                moving ? "-translate-y-1 opacity-40" : ""
              }`}
            >
              <Link
                href={`/product/${row.productSlug}`}
                className="relative h-[112px] w-[86px] shrink-0 overflow-hidden rounded-xl bg-cream"
                aria-label={row.productTitle}
              >
                {row.imageUrl ? (
                  <Image
                    src={optimizedImageUrl(row.imageUrl)}
                    alt={row.productTitle}
                    fill
                    sizes="86px"
                    className="object-cover"
                  />
                ) : (
                  <div className="cloth-window h-full w-full" />
                )}
              </Link>

              <div className="flex flex-1 flex-col">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <Link
                      href={`/product/${row.productSlug}`}
                      className="font-display text-lg leading-tight text-maroon"
                    >
                      {row.productTitle}
                    </Link>
                    {row.variantLabel ? (
                      <p className="mt-0.5 text-xs text-charcoal/55">
                        {row.variantLabel}
                      </p>
                    ) : null}
                    {row.stock <= 0 ? (
                      <p className="mt-1 text-[10px] font-bold uppercase tracking-[0.18em] text-burnt-red">
                        Out of stock
                      </p>
                    ) : row.stock <= LOW_STOCK_THRESHOLD ? (
                      <p className="mt-1 text-[10px] font-bold uppercase tracking-[0.18em] text-burnt-red">
                        Only {row.stock} left
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => remove(row.variantId)}
                    disabled={busy}
                    aria-label={`Remove ${row.productTitle}`}
                    className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-cocoa/55 transition duration-500 hover:bg-burnt-red/10 hover:text-burnt-red disabled:opacity-40"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>

                <div className="mt-auto flex items-center justify-between gap-3 pt-3">
                  <p className="text-sm text-charcoal">
                    {formatINR(row.unitPrice)}
                  </p>
                  <button
                    type="button"
                    onClick={() => moveToBag(row)}
                    disabled={row.stock <= 0 || busy}
                    className="inline-flex items-center gap-2 rounded-full bg-cocoa px-4 py-2 text-[10px] font-medium uppercase tracking-[0.18em] text-cream shadow-[0_8px_20px_rgba(140,106,90,0.2)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-45 disabled:hover:bg-cocoa"
                  >
                    <ShoppingBag className="h-3 w-3" aria-hidden="true" />
                    {row.stock <= 0
                      ? "Sold out"
                      : busy
                        ? "Moving…"
                        : "Move to bag"}
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function withId(ids: Set<string>, id: string, present: boolean): Set<string> {
  const next = new Set(ids);
  if (present) next.add(id);
  else next.delete(id);
  return next;
}

function WishlistEmpty() {
  return (
    <div className="flex flex-col items-center px-4 py-14 text-center">
      <span className="inline-flex h-16 w-16 items-center justify-center rounded-full border border-cocoa/20 text-cocoa">
        <Heart className="h-6 w-6" aria-hidden="true" />
      </span>
      <h2 className="mt-6 font-display text-[32px] leading-[1.1] text-maroon md:text-4xl">
        No pieces saved yet
      </h2>
      <p className="mt-3 max-w-sm text-sm leading-7 text-charcoal/60">
        Tap the heart on any piece you love — it will live here so you can come
        back to it later.
      </p>
      <Link
        href="/shop"
        className="mt-7 inline-flex items-center gap-2 border border-cocoa/24 bg-cream px-7 py-3 text-[11px] font-bold uppercase tracking-[0.24em] text-cocoa shadow-[0_14px_34px_rgba(140,106,90,0.14)] transition duration-1000 hover:bg-cocoa/12"
      >
        Enter the wardrobe
      </Link>
    </div>
  );
}
