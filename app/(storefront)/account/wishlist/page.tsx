import type { Metadata } from "next";
import { AccountWishlistView } from "@/components/storefront/account-wishlist-view";
import { getWishlist } from "@/lib/actions/account";
import { toWishlistRow } from "@/lib/wishlist";

export const metadata: Metadata = {
  title: "Your wishlist",
};

export default async function AccountWishlistPage() {
  const rows = await getWishlist().catch(() => []);
  return <AccountWishlistView items={rows.map(toWishlistRow)} />;
}
