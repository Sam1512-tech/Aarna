import { revalidatePath } from "next/cache";

/**
 * Refreshes every page that shows a product's price, stock or picture, so an
 * admin change is on the storefront straight away. Call it after the change is
 * saved, not inside the transaction.
 */
export function revalidateProductConsumers(slug?: string) {
  revalidatePath("/", "layout");
  revalidatePath("/shop", "layout");
  if (slug) revalidatePath(`/product/${slug}`);
  revalidatePath("/studio/products");
}
