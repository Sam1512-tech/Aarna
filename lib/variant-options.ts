/**
 * Which sizes and colours a shopper can pick on a product page. Plain
 * functions, tested without a browser (product-detail-view.tsx uses them).
 */

export interface VariantOption {
  size: string | null;
  color: string | null;
  stock: number;
}

export interface VariantChoice {
  size: string | null;
  color: string | null;
}

type OptionKind = keyof VariantChoice;

/** In stock in at least one combination — not only with what is picked now. */
export function isOptionAvailable(
  variants: VariantOption[],
  kind: OptionKind,
  value: string,
): boolean {
  return variants.some((v) => v[kind] === value && v.stock > 0);
}

/**
 * The choice after picking a size or a colour. The other half stays as it was
 * unless that combination is sold out; then it moves to the first one in stock,
 * so every piece still in stock can be reached.
 */
export function pickOption(
  variants: VariantOption[],
  current: VariantChoice,
  kind: OptionKind,
  value: string,
): VariantChoice {
  const other: OptionKind = kind === "size" ? "color" : "size";
  const picked = { ...current, [kind]: value };
  const inStock = variants.filter((v) => v[kind] === value && v.stock > 0);
  const keepsOther = picked[other] === null || inStock.some((v) => v[other] === picked[other]);
  if (keepsOther || inStock.length === 0) return picked;
  return { ...picked, [other]: inStock[0][other] };
}
