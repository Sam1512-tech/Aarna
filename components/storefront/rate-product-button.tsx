"use client";

import { Star, X } from "lucide-react";
import { useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { submitReview } from "@/lib/actions/reviews";
import { actionErrorMessage } from "@/lib/action-error";
import { useModalLock } from "@/hooks/use-modal-lock";

export function RateProductButton({
  orderItemId,
  productTitle,
  existingReview,
}: {
  orderItemId: string;
  productTitle: string;
  existingReview: { rating: number; body: string | null } | null;
}) {
  const [open, setOpen] = useState(false);
  const [reviewed, setReviewed] = useState<{ rating: number; body: string | null } | null>(
    existingReview,
  );

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="soft-link shrink-0 text-[11px] font-bold uppercase tracking-[0.16em] text-cocoa"
      >
        {reviewed ? "Edit review" : "Rate this"}
      </button>
      {open ? (
        <ReviewModal
          orderItemId={orderItemId}
          productTitle={productTitle}
          existingReview={reviewed}
          onCancel={() => setOpen(false)}
          onSubmitted={(saved) => {
            setReviewed(saved);
            setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

function ReviewModal({
  orderItemId,
  productTitle,
  existingReview,
  onCancel,
  onSubmitted,
}: {
  orderItemId: string;
  productTitle: string;
  existingReview: { rating: number; body: string | null } | null;
  onCancel: () => void;
  onSubmitted: (saved: { rating: number; body: string | null }) => void;
}) {
  const [rating, setRating] = useState(existingReview?.rating ?? 0);
  const [body, setBody] = useState(existingReview?.body ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const canSubmit = rating >= 1 && rating <= 5 && !pending;

  // Mounted only while open (parent conditionally renders it) — lock body
  // scroll and enable Escape-to-close for the whole lifetime.
  useModalLock(true, onCancel);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setError(null);
    startTransition(async () => {
      try {
        const trimmedBody = body.trim();
        await submitReview({
          orderItemId,
          rating,
          body: trimmedBody || undefined,
        });
        onSubmitted({ rating, body: trimmedBody || null });
      } catch (err) {
        setError(
          actionErrorMessage(err, "Couldn't submit review"),
        );
      }
    });
  }

  // Portaled to document.body — escapes the `.paper-grain` (app/globals.css)
  // `isolation: isolate` stacking-context trap that an inline (non-portaled)
  // fixed modal falls into on the account/orders page (also paper-grain
  // wrapped), which otherwise prevents it from ever painting above the
  // site's own fixed header regardless of z-index — same mechanism
  // confirmed live on account-addresses-view.tsx's near-identical modal.
  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-charcoal/40 backdrop-blur-sm md:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rate-product-title"
    >
      <button
        type="button"
        onClick={onCancel}
        aria-label="Close"
        className="absolute inset-0"
      />
      <form
        onSubmit={handleSubmit}
        // dvh (not vh) on mobile — mobile Safari/Chrome's collapsing URL bar
        // means plain vh can size this taller than what's actually visible.
        // Header and footer are separate non-scrolling flex children (below);
        // only the body between them scrolls.
        className="relative z-10 flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl bg-cream shadow-[0_-18px_60px_rgba(43,38,35,0.16)] md:max-h-[92vh] md:rounded-3xl"
      >
        <div className="flex items-start justify-between border-b border-cocoa/10 px-6 py-5 md:px-8">
          <div>
            <h2 id="rate-product-title" className="font-display text-3xl text-maroon">
              {existingReview ? "Edit your review" : "Rate this piece"}
            </h2>
            <p className="mt-1 truncate text-sm text-charcoal/60">
              {productTitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close"
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-cocoa hover:bg-cocoa/10"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="overflow-y-auto p-6 md:p-8">
          <div className="space-y-4">
            {/* Not a <label>: a tap on a label counts as a tap on the first
                button inside it, so a near miss set the rating to 1. */}
            <div role="group" aria-labelledby="rate-product-stars">
              <span
                id="rate-product-stars"
                className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55"
              >
                Your rating
              </span>
              <div className="mt-2 flex gap-1">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setRating(n)}
                    aria-label={`${n} star${n > 1 ? "s" : ""}`}
                    aria-pressed={n === rating}
                    className="p-2"
                  >
                    <Star
                      className={`h-7 w-7 transition duration-300 ${
                        n <= rating
                          ? "fill-maroon text-maroon"
                          : "fill-transparent text-cocoa/25"
                      }`}
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </div>
            </div>

            <label className="block">
              <span className="block text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
                Tell us more (optional)
              </span>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={4}
                placeholder="How did it fit, feel, wear?"
                className="mt-2 block w-full resize-none rounded-xl border border-cocoa/20 bg-cream px-4 py-3 text-base leading-6 text-charcoal outline-none transition duration-500 placeholder:text-charcoal/40 focus:border-cocoa"
              />
            </label>
          </div>

          {error ? (
            <p className="mt-3 text-xs text-burnt-red">{error}</p>
          ) : null}
        </div>

        {/* Extra bottom clearance for the iPhone home-indicator safe area
            (the app opts into viewport-fit=cover) — same fix already
            applied to the cart toast + return-exchange-modal footer. */}
        <div
          className="mt-auto flex gap-3 border-t border-cocoa/10 px-6 pt-4 md:px-8"
          style={{ paddingBottom: "calc(1.5rem + env(safe-area-inset-bottom))" }}
        >
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 rounded-2xl border border-cocoa/24 bg-cream py-3 text-[11px] font-bold uppercase tracking-[0.24em] text-cocoa"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="flex-1 rounded-2xl bg-maroon py-3 text-[11px] font-medium uppercase tracking-[0.24em] text-cream shadow-[0_18px_40px_rgba(74,31,31,0.22)] transition duration-500 hover:bg-maroon/90 disabled:opacity-50"
          >
            {pending
              ? "Submitting…"
              : existingReview
                ? "Update review"
                : "Submit review"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
