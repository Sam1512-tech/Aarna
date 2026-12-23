import { RUPEE_INPUT_ERROR, paiseToRupeesInput, parseRupeesToPaise } from "@/lib/money";
import { formatINR } from "@/lib/utils";

/** A size row as the product screen loaded it. */
export interface SavedVariant {
  color: string;
  sku: string;
  price: number;
  stock: number;
  isActive: boolean;
}

/** The same row as text boxes. */
export interface VariantFields {
  color: string;
  sku: string;
  price: string;
  stock: string;
  isActive: boolean;
}

export interface VariantChanges {
  color?: string | null;
  sku?: string;
  price?: number;
  stock?: number;
  /** The stock this screen loaded. The server refuses if it has moved since. */
  expectedStock?: number;
  isActive?: boolean;
}

export function variantFields(saved: SavedVariant): VariantFields {
  return {
    color: saved.color,
    sku: saved.sku,
    price: paiseToRupeesInput(saved.price),
    stock: String(saved.stock),
    isActive: saved.isActive,
  };
}

/**
 * What the admin really changed on a size row, and nothing else. Sending the
 * whole row used to write back the stock from when the page was opened, undoing
 * every sale since. `changes` is null when nothing changed.
 */
export function variantChanges(
  saved: SavedVariant,
  fields: VariantFields,
): { changes: VariantChanges | null; error?: string } {
  const price = parseRupeesToPaise(fields.price);
  const stock = /^\d{1,9}$/.test(fields.stock) ? Number(fields.stock) : null;
  const color = fields.color.trim();
  const sku = fields.sku.trim();

  if (price === null) return { changes: null, error: RUPEE_INPUT_ERROR };
  if (stock === null) return { changes: null, error: "Enter the stock as a whole number" };
  if (!sku) return { changes: null, error: "SKU can't be empty" };

  const changes: VariantChanges = {};
  if (color !== saved.color) changes.color = color || null;
  if (sku !== saved.sku) changes.sku = sku;
  if (price !== saved.price) changes.price = price;
  if (stock !== saved.stock) {
    changes.stock = stock;
    changes.expectedStock = saved.stock;
  }
  if (fields.isActive !== saved.isActive) changes.isActive = fields.isActive;

  return { changes: Object.keys(changes).length > 0 ? changes : null };
}

/** The part of the "saved" message that says what a new selling price did to the sizes. */
export function sizePriceNote(price: number, moved: number, kept: number): string {
  const sizes = (n: number) => `${n} ${n === 1 ? "size" : "sizes"}`;
  const notes: string[] = [];
  if (moved > 0) notes.push(`${sizes(moved)} changed to ${formatINR(price)}.`);
  if (kept > 0) {
    notes.push(
      `${sizes(kept)} kept ${kept === 1 ? "its" : "their"} own price. Change ${kept === 1 ? "it" : "them"} under Sizes & tags.`,
    );
  }
  return notes.join(" ");
}
