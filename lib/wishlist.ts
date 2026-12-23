import type { getWishlist } from "@/lib/actions/account";

/** One piece on the wishlist page. */
export interface WishlistRow {
  variantId: string;
  productSlug: string;
  productTitle: string;
  variantLabel: string | null;
  imageUrl: string | null;
  unitPrice: number;
  /** Real, live stock (0 if it can't be bought) — not just a boolean, so this
   *  page can say the same honest thing cart/PDP already say. */
  stock: number;
}

type SavedPiece = Awaited<ReturnType<typeof getWishlist>>[number];

/** Used for the first load (server) and for the re-read when the page appears (browser). */
export function toWishlistRow(piece: SavedPiece): WishlistRow {
  return {
    variantId: piece.variantId,
    productSlug: piece.productSlug,
    productTitle: piece.productTitle,
    variantLabel: [piece.size, piece.color].filter(Boolean).join(" / ") || null,
    imageUrl: piece.imageUrl,
    unitPrice: piece.price,
    stock: piece.stock,
  };
}
