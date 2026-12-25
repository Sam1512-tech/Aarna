"use client";

import { useMemo, useState, useTransition } from "react";
import Image from "next/image";
import { Printer, Trash2, Plus } from "lucide-react";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Field,
  FormSection,
  FormShell,
  Select,
  SubmitBar,
  Textarea,
  TextInput,
  slugify,
} from "@/components/admin/admin-form";
import { CloudinaryImagePicker } from "@/components/admin/cloudinary-image-picker";
import { openPdf } from "@/components/admin/open-pdf";
import { optimizedImageUrl } from "@/lib/media";
import { changedFields } from "@/lib/admin/changed-fields";
import { moveItem } from "@/lib/admin/image-order";
import {
  sizePriceNote,
  variantChanges,
  variantFields,
  type VariantFields,
} from "@/lib/admin/variant-changes";
import {
  addProductImage,
  createVariant,
  deleteVariants,
  removeProductImage,
  reorderProductImages,
  updateProduct,
  updateVariants,
} from "@/lib/actions/admin/products";
import { actionErrorMessage } from "@/lib/action-error";
import { uploadAdminImage } from "@/lib/cloudinary/upload-client";
import { MAX_PICTURES_AT_ONCE } from "@/lib/images/add-in-turn";
import { RUPEE_INPUT_ERROR, paiseToRupeesInput, parseRupeesToPaise } from "@/lib/money";

type ProductStatus = "draft" | "active" | "archived";

interface Variant {
  id: string;
  size: string;
  color: string;
  sku: string;
  price: number;
  stock: number;
  weightGrams: number | null;
  isActive: boolean;
}

interface Img {
  id: string;
  url: string;
  altText: string;
  sortOrder: number;
}

interface ProductDraft {
  id: string;
  title: string;
  slug: string;
  styleCode: string | null;
  description: string;
  fabric: string;
  washCare: string;
  basePrice: number;
  mrp: number | null;
  categoryId: string | null;
  status: ProductStatus;
  variants: Variant[];
  images: Img[];
}

export function ProductEditView({
  product: initial,
  categories,
}: {
  product: ProductDraft;
  categories: { id: string; name: string }[];
}) {
  const [product, setProduct] = useState(initial);

  return (
    <div className="mt-6 space-y-8">
      <BasicsForm
        product={product}
        categories={categories}
        onSaved={(p, movedVariantIds) =>
          setProduct((prev) => ({
            ...prev,
            ...p,
            variants: prev.variants.map((v) =>
              movedVariantIds.includes(v.id) ? { ...v, price: p.basePrice } : v,
            ),
          }))
        }
      />
      <VariantsSection
        productId={product.id}
        styleCode={product.styleCode}
        variants={product.variants}
        onChange={(update) => setProduct((p) => ({ ...p, variants: update(p.variants) }))}
      />
      <ImagesSection
        productId={product.id}
        images={product.images}
        onChange={(update) => setProduct((p) => ({ ...p, images: update(p.images) }))}
      />
      <PrintTagsCard variants={product.variants} />
    </div>
  );
}

// ── Basics form ──────────────────────────────────────────────────────────────

function BasicsForm({
  product,
  categories,
  onSaved,
}: {
  product: ProductDraft;
  categories: { id: string; name: string }[];
  onSaved: (
    fields: Omit<ProductDraft, "id" | "styleCode" | "variants" | "images">,
    movedVariantIds: string[],
  ) => void;
}) {
  const [title, setTitle] = useState(product.title);
  const [slug, setSlug] = useState(product.slug);
  const [description, setDescription] = useState(product.description);
  const [fabric, setFabric] = useState(product.fabric);
  const [washCare, setWashCare] = useState(product.washCare);
  const [priceRupees, setPriceRupees] = useState(paiseToRupeesInput(product.basePrice));
  const [mrpRupees, setMrpRupees] = useState(
    product.mrp !== null ? paiseToRupeesInput(product.mrp) : "",
  );
  const [categoryId, setCategoryId] = useState(product.categoryId ?? "");
  const [status, setStatus] = useState<ProductStatus>(product.status);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const basePrice = parseRupeesToPaise(priceRupees);
  const mrp = mrpRupees.trim() ? parseRupeesToPaise(mrpRupees) : null;
  const priceError = priceRupees.trim() && basePrice === null ? RUPEE_INPUT_ERROR : undefined;
  const mrpError = mrpRupees.trim() && mrp === null ? RUPEE_INPUT_ERROR : undefined;
  const canSubmit =
    title.trim().length >= 2 && slug.length >= 2 && basePrice !== null && !mrpError && !pending;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit || basePrice === null) return;
    setError(null);
    setSaved(null);

    const changes = changedFields(
      {
        title: product.title,
        slug: product.slug,
        description: product.description || null,
        fabric: product.fabric || null,
        washCare: product.washCare || null,
        basePrice: product.basePrice,
        mrp: product.mrp,
        categoryId: product.categoryId,
        status: product.status,
      },
      {
        title: title.trim(),
        slug,
        description: description.trim() || null,
        fabric: fabric.trim() || null,
        washCare: washCare.trim() || null,
        basePrice,
        mrp,
        categoryId: categoryId || null,
        status,
      },
    );
    if (Object.keys(changes).length === 0) {
      setSaved("Nothing to save.");
      return;
    }

    startTransition(async () => {
      try {
        const {
          product: updated,
          movedVariantIds,
          keptOwnPrice,
        } = await updateProduct(product.id, changes);
        onSaved(
          {
            title: updated.title,
            slug: updated.slug,
            description: updated.description ?? "",
            fabric: updated.fabric ?? "",
            washCare: updated.washCare ?? "",
            basePrice: updated.basePrice,
            mrp: updated.mrp,
            categoryId: updated.categoryId,
            status: updated.status as ProductStatus,
          },
          movedVariantIds,
        );
        const note = sizePriceNote(updated.basePrice, movedVariantIds.length, keptOwnPrice);
        setSaved(["Basics saved.", note].filter(Boolean).join(" "));
      } catch (err) {
        setError(actionErrorMessage(err, "Couldn't save product."));
      }
    });
  }

  return (
    <FormShell onSubmit={handleSubmit}>
      <FormSection title="Basics">
        <Field label="Title" required wide>
          <TextInput
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <Field label="Url slug" required wide hint={`/product/${slug}`}>
          <TextInput
            value={slug}
            onChange={(e) => setSlug(slugify(e.target.value))}
          />
        </Field>
        <Field label="Style code" wide hint="Auto-generated · used to build tag SKUs">
          <TextInput value={product.styleCode ?? "—"} disabled readOnly className="font-mono" />
        </Field>
        <Field label="Category" wide>
          <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">— uncategorised —</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Description" wide>
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
      </FormSection>

      <FormSection title="Pricing">
        <Field
          label="Selling price (₹)"
          required
          hint="Sizes still on the old price change with it. Sizes with their own price stay."
          error={priceError}
        >
          <TextInput inputMode="decimal" value={priceRupees}
            onChange={(e) => setPriceRupees(e.target.value)} />
        </Field>
        <Field label="MRP (₹)" hint="Blank = same as selling price" error={mrpError}>
          <TextInput inputMode="decimal" value={mrpRupees}
            onChange={(e) => setMrpRupees(e.target.value)} />
        </Field>
      </FormSection>

      <FormSection title="Care & compliance">
        <Field label="Fabric composition" wide>
          <TextInput value={fabric} onChange={(e) => setFabric(e.target.value)} />
        </Field>
        <Field label="Wash care" wide>
          <TextInput value={washCare} onChange={(e) => setWashCare(e.target.value)} />
        </Field>
      </FormSection>

      <FormSection title="Visibility">
        <Field label="Status" wide>
          <Select value={status} onChange={(e) => setStatus(e.target.value as ProductStatus)}>
            <option value="draft">Draft — hidden</option>
            <option value="active">Active — live</option>
            <option value="archived">Archived — hidden, kept</option>
          </Select>
        </Field>
      </FormSection>

      {saved ? (
        <p className="text-xs text-cocoa">{saved}</p>
      ) : null}
      <SubmitBar
        cancelHref="/studio/products"
        pending={pending}
        label="Save changes"
        error={error}
        disabled={!canSubmit}
      />
    </FormShell>
  );
}

// ── Variants section ─────────────────────────────────────────────────────────
//
// Sizes are independent — clicking one only ever adds/removes that one size.
// Each size owns its own list of tags (colors); adding, editing, or removing a
// tag under one size never touches any other size's tags. A size only becomes
// a real DB row once it has at least one tag (a variant needs a sku+price).

const PRESET_SIZES = ["XS", "S", "M", "L", "XL", "XXL"];

type SavedRow = Awaited<ReturnType<typeof updateVariants>>[number];

function toVariant(row: SavedRow): Variant {
  return {
    id: row.id,
    size: row.size ?? "",
    color: row.color ?? "",
    sku: row.sku,
    price: row.price,
    stock: row.stock,
    weightGrams: row.weightGrams ?? null,
    isActive: row.isActive,
  };
}

function without<T>(record: Record<string, T>, ids: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([id]) => !ids.includes(id)));
}

function VariantsSection({
  productId,
  styleCode,
  variants,
  onChange,
}: {
  productId: string;
  styleCode: string | null;
  variants: Variant[];
  /** Takes an updater, so two saves finishing together can't undo each other. */
  onChange: (update: (prev: Variant[]) => Variant[]) => void;
}) {
  // What the admin has typed on each row but not saved, kept per field: a field
  // nobody touched keeps following the saved value (e.g. a new selling price).
  const [drafts, setDrafts] = useState<Record<string, Partial<VariantFields>>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [busyIds, setBusyIds] = useState<string[]>([]);
  // Sizes explicitly opened by the admin that have no tags (variants) yet —
  // these exist only in local UI state until the first tag is added.
  const [draftSizes, setDraftSizes] = useState<string[]>([]);
  const [customSize, setCustomSize] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  const sizeGroups = useMemo(() => {
    const map = new Map<string, Variant[]>();
    for (const v of variants) {
      const key = v.size || "(no size)";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(v);
    }
    return map;
  }, [variants]);

  const activeSizes = useMemo(() => {
    const fromVariants = [...sizeGroups.keys()];
    return [...new Set([...fromVariants, ...draftSizes])];
  }, [sizeGroups, draftSizes]);

  const rows = new Map(
    variants.map((v) => {
      const fields = { ...variantFields(v), ...drafts[v.id] };
      return [v.id, { fields, ...variantChanges(v, fields) }];
    }),
  );
  const unsaved = variants.filter((v) => rows.get(v.id)!.changes || rows.get(v.id)!.error);
  const unsavedHasError = unsaved.some((v) => rows.get(v.id)!.error);

  function editRow(id: string, edit: Partial<VariantFields>) {
    setDrafts((d) => ({ ...d, [id]: { ...d[id], ...edit } }));
    setRowErrors((e) => without(e, [id]));
  }

  function saveRows(ids: string[]) {
    const updates = ids.flatMap((id) => {
      const changes = rows.get(id)?.changes;
      return changes ? [{ id, changes }] : [];
    });
    if (updates.length === 0) return;
    setError(null);
    setRowErrors({});
    setBusyIds((busy) => [...busy, ...ids]);
    startTransition(async () => {
      try {
        const saved = new Map((await updateVariants(updates)).map((v) => [v.id, toVariant(v)]));
        onChange((prev) => prev.map((v) => saved.get(v.id) ?? v));
        setDrafts((d) => without(d, ids));
      } catch (err) {
        const message = actionErrorMessage(err, "Couldn't save");
        if (ids.length === 1) setRowErrors({ [ids[0]]: message });
        else setError(message);
      } finally {
        setBusyIds((busy) => busy.filter((id) => !ids.includes(id)));
      }
    });
  }

  function deleteRow(v: Variant) {
    if (!confirm(`Delete tag ${v.sku}? This cannot be undone.`)) return;
    setBusyIds((busy) => [...busy, v.id]);
    startTransition(async () => {
      try {
        await deleteVariants([v.id]);
        onChange((prev) => prev.filter((x) => x.id !== v.id));
      } catch (err) {
        setRowErrors({ [v.id]: actionErrorMessage(err, "Couldn't delete") });
      } finally {
        setBusyIds((busy) => busy.filter((id) => id !== v.id));
      }
    });
  }

  function addSize(size: string) {
    if (!size || activeSizes.includes(size)) return;
    setDraftSizes((s) => [...s, size]);
  }

  function removeSize(size: string) {
    const existing = sizeGroups.get(size) ?? [];
    if (existing.length === 0) {
      setDraftSizes((s) => s.filter((x) => x !== size));
      return;
    }
    if (
      !confirm(
        `Remove size "${size}"? This deletes all ${existing.length} tag(s) under it.`,
      )
    ) {
      return;
    }
    setError(null);
    setRemoving(size);
    startTransition(async () => {
      try {
        const ids = existing.map((v) => v.id);
        await deleteVariants(ids);
        onChange((prev) => prev.filter((v) => !ids.includes(v.id)));
        setDraftSizes((s) => s.filter((x) => x !== size));
      } catch (err) {
        setError(actionErrorMessage(err, "Couldn't remove size."));
      } finally {
        setRemoving(null);
      }
    });
  }

  function handleAddCustomSize(e: React.FormEvent) {
    e.preventDefault();
    const s = customSize.trim();
    if (!s) return;
    addSize(s);
    setCustomSize("");
  }

  return (
    <section className="rounded-2xl border border-cocoa/12 bg-cream p-5 shadow-[0_10px_28px_rgba(43,38,35,0.04)] md:p-6">
      <div className="border-b border-cocoa/10 pb-4">
        <h2 className="font-display text-xl uppercase text-maroon">sizes &amp; tags</h2>
        <p className="mt-1 text-xs text-charcoal/55">
          Click a size to add it on its own — nothing else gets added automatically.
          Each size manages its own tags independently.
        </p>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        {PRESET_SIZES.map((s) => {
          const active = activeSizes.includes(s);
          return (
            <button
              key={s}
              type="button"
              onClick={() => (active ? removeSize(s) : addSize(s))}
              disabled={removing === s}
              aria-pressed={active}
              className={`rounded-full border px-4 py-2 text-sm uppercase tracking-wide transition duration-300 disabled:opacity-50 ${
                active
                  ? "border-maroon bg-maroon text-cream"
                  : "border-cocoa/25 bg-cream text-charcoal/70 hover:border-cocoa"
              }`}
            >
              {s}
            </button>
          );
        })}
      </div>

      <form onSubmit={handleAddCustomSize} className="mt-3 flex gap-2">
        <input
          value={customSize}
          onChange={(e) => setCustomSize(e.target.value)}
          placeholder="custom size (e.g. Free Size, 34)"
          aria-label="Custom size"
          className={`${variantInputClass} max-w-xs`}
        />
        <button
          type="submit"
          disabled={!customSize.trim()}
          className="inline-flex items-center gap-2 rounded-full border border-cocoa/22 bg-cream px-4 py-2 text-[11px] font-medium uppercase tracking-[0.18em] text-cocoa transition duration-500 hover:border-cocoa disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          add size
        </button>
      </form>
      {activeSizes.length === 0 ? (
        <p className="mt-6 text-sm text-charcoal/55">
          No sizes added yet. Click a size above, then add tags under it so
          customers can buy this product.
        </p>
      ) : (
        <div className="mt-6 space-y-5">
          {activeSizes.map((size) => (
            <SizeGroup
              key={size}
              productId={productId}
              styleCode={styleCode}
              size={size}
              tags={sizeGroups.get(size) ?? []}
              onRemoveSize={() => removeSize(size)}
              onTagAdded={(v) => onChange((prev) => [...prev, v])}
              renderTag={(v) => {
                const row = rows.get(v.id)!;
                return (
                  <TagRow
                    key={v.id}
                    sku={v.sku}
                    fields={row.fields}
                    error={row.error ?? rowErrors[v.id]}
                    canSave={row.changes !== null}
                    busy={busyIds.includes(v.id)}
                    onEdit={(edit) => editRow(v.id, edit)}
                    onSave={() => saveRows([v.id])}
                    onDelete={() => deleteRow(v)}
                  />
                );
              }}
            />
          ))}
        </div>
      )}

      {error ? <p className="mt-4 text-xs text-burnt-red">{error}</p> : null}
      {unsaved.length > 1 ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-cocoa/10 pt-4">
          <p className="text-xs text-charcoal/60">
            {unsavedHasError
              ? "Fix the rows marked in red, then save them together."
              : `${unsaved.length} rows have unsaved changes.`}
          </p>
          <button
            type="button"
            onClick={() => saveRows(unsaved.map((v) => v.id))}
            disabled={unsavedHasError || busyIds.length > 0}
            className="rounded-full bg-cocoa px-4 py-2 text-[11px] font-medium uppercase tracking-[0.16em] text-cream transition duration-500 hover:bg-cocoa/90 disabled:opacity-40"
          >
            {busyIds.length > 1 ? "saving…" : "save all changes"}
          </button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * Client-side preview only — mirrors the server's colorCodeFrom/sizeCodeFrom
 * in lib/actions/admin/products.ts. The server always regenerates and is the
 * source of truth (handles collisions), this just shows the admin what to
 * expect before they hit "add tag".
 */
function previewSku(styleCode: string | null, color: string, size: string): string {
  const colorCode = color.replace(/[^a-zA-Z]/g, "").toUpperCase().slice(0, 3) || "STD";
  const sizeCode = size.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 4) || "OS";
  return `${styleCode ?? "…"}-${colorCode}-${sizeCode}`;
}

// text-base (not text-sm) below sm: — iOS Safari auto-zooms the whole page
// when a focused input/select/textarea computes to under 16px font-size.
const variantInputClass =
  "w-full rounded-lg border border-cocoa/20 bg-cream px-3 py-2 text-base text-charcoal outline-none transition duration-300 focus:border-cocoa disabled:opacity-60 sm:text-sm";

function SizeGroup({
  productId,
  styleCode,
  size,
  tags,
  onRemoveSize,
  onTagAdded,
  renderTag,
}: {
  productId: string;
  styleCode: string | null;
  size: string;
  tags: Variant[];
  onRemoveSize: () => void;
  onTagAdded: (v: Variant) => void;
  renderTag: (v: Variant) => React.ReactNode;
}) {
  const [adding, setAdding] = useState(false);

  function handleAdded(v: Variant) {
    onTagAdded(v);
    setAdding(false);
  }

  return (
    <div className="rounded-xl border border-cocoa/15 bg-cream/50 p-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-bold uppercase tracking-[0.18em] text-cocoa">
          size {size}
        </h3>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAdding((s) => !s)}
            aria-expanded={adding}
            className="inline-flex items-center gap-1.5 rounded-full bg-cocoa px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.16em] text-cream transition duration-500 hover:bg-cocoa/90"
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            {adding ? "close" : "add tag"}
          </button>
          <button
            type="button"
            onClick={onRemoveSize}
            className="rounded-full border border-burnt-red/25 bg-cream p-1.5 text-burnt-red transition duration-500 hover:bg-burnt-red/10"
            aria-label={`remove size ${size}`}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {adding ? (
        <AddTagRow
          productId={productId}
          styleCode={styleCode}
          size={size}
          onAdded={handleAdded}
          onCancel={() => setAdding(false)}
        />
      ) : null}

      {tags.length === 0 ? (
        <p className="mt-3 text-xs text-charcoal/50">
          No tags yet for this size. Add one so it&rsquo;s purchasable.
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-cocoa/10">{tags.map(renderTag)}</ul>
      )}
    </div>
  );
}

function AddTagRow({
  productId,
  styleCode,
  size,
  onAdded,
  onCancel,
}: {
  productId: string;
  styleCode: string | null;
  size: string;
  onAdded: (v: Variant) => void;
  onCancel: () => void;
}) {
  const [color, setColor] = useState("");
  const [sku, setSku] = useState("");
  const [skuEdited, setSkuEdited] = useState(false);
  const [priceRupees, setPriceRupees] = useState("");
  const [stock, setStock] = useState("0");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // Legacy products (created before the style-code feature) have
  // styleCode: null until their first new tag is added — the server lazily
  // backfills it on submit. Showing "…-MRN-M" there would look like a real
  // partial SKU when it isn't; show nothing (with an explanatory
  // placeholder) instead until a style code actually exists.
  const effectiveSku = skuEdited
    ? sku
    : styleCode
      ? previewSku(styleCode, color, size)
      : "";
  const price = parseRupeesToPaise(priceRupees);
  const canSubmit = price !== null && !pending;

  function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit || price === null) return;
    setError(null);
    startTransition(async () => {
      try {
        const created = await createVariant(productId, {
          size,
          color: color.trim() || undefined,
          sku: skuEdited ? sku.trim() : undefined,
          price,
          stock: Number.parseInt(stock, 10) || 0,
        });
        onAdded(toVariant(created));
      } catch (err) {
        setError(actionErrorMessage(err, "Couldn't add tag."));
      }
    });
  }

  return (
    <form
      onSubmit={handleAdd}
      className="mt-3 rounded-xl border border-cocoa/15 bg-cream/80 p-4"
      noValidate
    >
      <div className="grid gap-3 sm:grid-cols-[1.4fr_1.4fr_1fr_1fr]">
        <label className="block">
          <span className="block text-[10px] font-medium uppercase tracking-[0.14em] text-charcoal/45">
            tag / color
          </span>
          <input
            placeholder="e.g. maroon (optional)"
            value={color}
            onChange={(e) => setColor(e.target.value)}
            aria-label="Tag / color"
            className={`mt-1 ${variantInputClass}`}
          />
        </label>
        <label className="block">
          <span className="block text-[10px] font-medium uppercase tracking-[0.14em] text-charcoal/45">
            sku
          </span>
          <input
            placeholder={styleCode ? "auto" : "assigned on save"}
            value={effectiveSku}
            onChange={(e) => { setSku(e.target.value); setSkuEdited(true); }}
            aria-label="SKU"
            className={`mt-1 ${variantInputClass} font-mono`}
          />
        </label>
        <label className="block">
          <span className="block text-[10px] font-medium uppercase tracking-[0.14em] text-charcoal/45">
            price (₹) <span className="text-burnt-red">*</span>
          </span>
          <input
            inputMode="decimal"
            placeholder="0.00"
            value={priceRupees}
            onChange={(e) => setPriceRupees(e.target.value)}
            aria-label="Price"
            className={`mt-1 ${variantInputClass}`}
          />
        </label>
        <label className="block">
          <span className="block text-[10px] font-medium uppercase tracking-[0.14em] text-charcoal/45">
            stock
          </span>
          <input
            inputMode="numeric"
            placeholder="0"
            value={stock}
            onChange={(e) => setStock(e.target.value.replace(/\D/g, ""))}
            aria-label="Stock"
            className={`mt-1 ${variantInputClass}`}
          />
        </label>
      </div>
      <p className="mt-1.5 text-[11px] text-charcoal/45">
        SKU auto-fills from the style code, tag, and size — edit it to override.
      </p>
      {priceRupees.trim() && price === null ? (
        <p className="mt-2 text-xs text-burnt-red">{RUPEE_INPUT_ERROR}</p>
      ) : null}
      {error ? <p className="mt-2 text-xs text-burnt-red">{error}</p> : null}
      <div className="mt-3 flex items-center justify-end gap-2">
        <button type="button" onClick={onCancel}
          className="inline-flex items-center rounded-full border border-cocoa/22 bg-cream px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cocoa transition duration-500 hover:border-cocoa">
          cancel
        </button>
        <button type="submit" disabled={!canSubmit}
          className="inline-flex items-center rounded-full bg-cocoa px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cream transition duration-500 hover:bg-cocoa/90 disabled:opacity-50">
          {pending ? "adding…" : "add tag"}
        </button>
      </div>
    </form>
  );
}

function TagRow({
  sku,
  fields,
  error,
  canSave,
  busy,
  onEdit,
  onSave,
  onDelete,
}: {
  sku: string;
  fields: VariantFields;
  error?: string;
  canSave: boolean;
  busy: boolean;
  onEdit: (edit: Partial<VariantFields>) => void;
  onSave: () => void;
  onDelete: () => void;
}) {
  return (
    <li className="py-3">
      <div className="grid items-center gap-3 sm:grid-cols-[1.4fr_1.4fr_1fr_1fr_auto]">
        <input value={fields.color} onChange={(e) => onEdit({ color: e.target.value })} disabled={busy}
          placeholder="tag (e.g. color)" aria-label="Tag / color" className={variantInputClass} />
        <input value={fields.sku} onChange={(e) => onEdit({ sku: e.target.value })} disabled={busy}
          placeholder="SKU" aria-label="SKU" className={`${variantInputClass} font-mono`} />
        <input inputMode="decimal" value={fields.price} disabled={busy}
          onChange={(e) => onEdit({ price: e.target.value })}
          placeholder="price" aria-label="Price" className={variantInputClass} />
        <input inputMode="numeric" value={fields.stock} disabled={busy}
          onChange={(e) => onEdit({ stock: e.target.value.replace(/\D/g, "") })}
          placeholder="stock" aria-label="Stock" className={variantInputClass} />
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onSave} disabled={!canSave || busy}
            className="rounded-full bg-cocoa px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.16em] text-cream transition duration-500 hover:bg-cocoa/90 disabled:opacity-40">
            {busy ? "…" : "save"}
          </button>
          <button type="button" onClick={onDelete} disabled={busy}
            className="rounded-full border border-burnt-red/25 bg-cream p-1.5 text-burnt-red transition duration-500 hover:bg-burnt-red/10"
            aria-label={`delete tag ${sku}`}>
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
      <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs text-charcoal/60">
        <input type="checkbox" checked={fields.isActive} disabled={busy}
          onChange={(e) => onEdit({ isActive: e.target.checked })}
          className="h-3.5 w-3.5 accent-cocoa" />
        Active
      </label>
      {error ? <p className="mt-1 text-xs text-burnt-red">{error}</p> : null}
    </li>
  );
}

// ── Images section ───────────────────────────────────────────────────────────

function ImagesSection({
  productId,
  images,
  onChange,
}: {
  productId: string;
  images: Img[];
  onChange: (update: (images: Img[]) => Img[]) => void;
}) {
  const [alt, setAlt] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, startTransition] = useTransition();
  const [adding, setAdding] = useState(false);
  const pending = saving || adding;

  // The picker is always shown empty (`value={null}`) — this is an
  // "add more" flow, not an edit-one-slot flow, so it never reflects an
  // already-saved image back into itself. Each picked image is saved as soon as
  // it's uploaded. The server numbers it (after the last one): the images this
  // was called with don't include the ones just added before it.
  async function handlePicked(url: string | null) {
    if (!url) return;
    try {
      const created = await addProductImage(productId, {
        url,
        altText: alt.trim() || undefined,
      });
      onChange((current) => [
        ...current,
        {
          id: created.id,
          url: created.url,
          altText: created.altText ?? "",
          sortOrder: created.sortOrder,
        },
      ]);
    } catch (err) {
      throw new Error(actionErrorMessage(err, "Couldn't add image"));
    }
  }

  function handleRemove(id: string) {
    if (!confirm("Remove this image?")) return;
    startTransition(async () => {
      try {
        await removeProductImage(id);
        onChange((current) => current.filter((img) => img.id !== id));
      } catch (err) {
        setError(actionErrorMessage(err, "Couldn't remove image"));
      }
    });
  }

  // Mouse needs a small drag distance (so a plain click on a picture or its
  // delete button never starts a drag); touch needs a short press-and-hold (so
  // scrolling the page with a finger still works); keyboard gets the standard
  // lift-with-Space / move-with-arrows / drop-with-Space.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id || pending) return;
    const from = images.findIndex((img) => img.id === active.id);
    const to = images.findIndex((img) => img.id === over.id);
    const next = moveItem(images, from, to);
    if (next === images) return;

    // Show the new order straight away (numbered 0, 1, 2… exactly as the server
    // will store it); put the old one back if the save fails.
    const previous = images;
    onChange(() => next.map((img, i) => ({ ...img, sortOrder: i })));
    setError(null);
    startTransition(async () => {
      try {
        await reorderProductImages(
          productId,
          next.map((img) => img.id),
        );
      } catch (err) {
        onChange(() => previous);
        setError(actionErrorMessage(err, "Couldn't save the new order"));
      }
    });
  }

  return (
    <section className="rounded-2xl border border-cocoa/12 bg-cream p-5 shadow-[0_10px_28px_rgba(43,38,35,0.04)] md:p-6">
      <h2 className="border-b border-cocoa/10 pb-4 font-display text-xl uppercase text-maroon">
        images
      </h2>

      <div className="mt-4 grid gap-4 sm:grid-cols-[auto_1fr] sm:items-start">
        <CloudinaryImagePicker
          value={null}
          onChange={handlePicked}
          uploadImage={(file) => uploadAdminImage(file, "aarna/products")}
          multiple
          onStart={() => {
            setAdding(true);
            setError(null);
          }}
          onDone={(allAdded) => {
            setAdding(false);
            // Kept for another try at the ones that failed.
            if (allAdded) setAlt("");
          }}
          folder="aarna/products"
          aspect="4/5"
          label="Add images"
          hint={`Pick one or more images, up to ${MAX_PICTURES_AT_ONCE} at a time. You can change their order below.`}
        />
        <label className="block">
          <span className="text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
            alt text
          </span>
          <input
            value={alt}
            disabled={adding}
            onChange={(e) => setAlt(e.target.value)}
            placeholder="optional — describes the image for accessibility/SEO"
            className={`mt-3 ${variantInputClass}`}
          />
          <p className="mt-2 text-xs text-charcoal/55">
            Applies to all the images you pick next.
          </p>
        </label>
      </div>
      {pending ? (
        <p className="mt-2 text-xs text-charcoal/55">
          {adding ? "Adding images… keep this page open." : "Saving…"}
        </p>
      ) : null}
      {error ? <p className="mt-1 text-xs text-burnt-red">{error}</p> : null}

      {images.length === 0 ? (
        <p className="mt-5 text-sm text-charcoal/55">No images yet.</p>
      ) : (
        <>
          <p className="mt-5 text-xs text-charcoal/55">
            {images.length > 1
              ? "Drag the pictures to rearrange them (touch screens: press and hold, then drag). "
              : ""}
            The first picture is the main one — it&apos;s what shows in listings
            and comes first on the product page.
          </p>
          {/* A fixed id keeps dnd-kit's generated aria ids identical between the
              server render and the browser (otherwise React reports a
              hydration mismatch). */}
          <DndContext
            id="product-images"
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={images.map((img) => img.id)}
              strategy={rectSortingStrategy}
            >
              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {images.map((img, index) => (
                  <SortableImageTile
                    key={img.id}
                    img={img}
                    position={index + 1}
                    disabled={pending}
                    onRemove={() => handleRemove(img.id)}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        </>
      )}
    </section>
  );
}

/**
 * One draggable picture. The picture itself is the drag target (listeners and
 * the keyboard/ARIA attributes live on it); the delete button is a *sibling*,
 * not a child, so it stays a plain button and a click on it never starts a drag.
 */
function SortableImageTile({
  img,
  position,
  disabled,
  onRemove,
}: {
  img: Img;
  position: number;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: img.id, disabled });

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 20 : undefined,
      }}
      className={`group relative overflow-hidden rounded-xl border bg-cream ${
        isDragging
          ? "border-cocoa shadow-[0_14px_34px_rgba(43,38,35,0.28)] ring-2 ring-cocoa/40"
          : "border-cocoa/12"
      }`}
    >
      <div
        {...attributes}
        {...listeners}
        aria-label={`Picture ${position}${position === 1 ? " (main)" : ""} — drag to rearrange`}
        className={`relative aspect-square touch-manipulation select-none outline-none focus-visible:ring-2 focus-visible:ring-cocoa ${
          disabled ? "cursor-wait" : isDragging ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        <Image
          src={optimizedImageUrl(img.url)}
          alt={img.altText || "product image"}
          fill
          sizes="200px"
          draggable={false}
          className="pointer-events-none object-cover"
        />
        <span
          className={`pointer-events-none absolute left-1.5 top-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.14em] shadow ${
            position === 1 ? "bg-maroon text-cream" : "bg-cream/90 text-charcoal/70"
          }`}
        >
          {position === 1 ? "main" : position}
        </span>
      </div>
      <button
        type="button"
        onClick={onRemove}
        disabled={disabled}
        aria-label={`Remove picture ${position}`}
        className="absolute right-1.5 top-1.5 inline-flex h-7 w-7 items-center justify-center rounded-full bg-cream/90 text-burnt-red opacity-0 shadow transition duration-300 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-cream"
      >
        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

// ── Print tags ───────────────────────────────────────────────────────────────
//
// Checkbox + quantity per tag, instead of a single "print everything, one
// each" link — lets the admin print exactly the sizes/colors (and however
// many copies) they actually need right now, e.g. just the 3 tags for a
// newly-restocked color.

function PrintTagsCard({
  variants,
}: {
  variants: Variant[];
}) {
  const sorted = useMemo(
    () =>
      [...variants].sort((a, b) =>
        (a.size + a.color).localeCompare(b.size + b.color),
      ),
    [variants],
  );

  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [qty, setQty] = useState<Record<string, string>>({});
  const [printing, setPrinting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function qtyFor(v: Variant) {
    return qty[v.id] ?? String(Math.max(1, v.stock));
  }

  function toggle(id: string) {
    setSelected((s) => ({ ...s, [id]: !s[id] }));
  }

  function selectAll() {
    setSelected(Object.fromEntries(sorted.map((v) => [v.id, true])));
  }

  function selectNone() {
    setSelected({});
  }

  async function handlePrint() {
    const items = sorted
      .filter((v) => selected[v.id])
      .map((v) => ({
        variantId: v.id,
        quantity: Math.max(1, Number.parseInt(qtyFor(v), 10) || 1),
      }));
    if (items.length === 0) {
      setError("Select at least one tag");
      return;
    }
    setError(null);
    setPrinting(true);
    try {
      await openPdf(
        "/api/admin/hang-tags/print",
        { items },
        { fileName: "aarna-hang-tags.pdf", failed: "Couldn't generate tags" },
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't generate tags");
    } finally {
      setPrinting(false);
    }
  }

  const selectedCount = Object.values(selected).filter(Boolean).length;

  return (
    <section className="rounded-2xl border border-cocoa/12 bg-cream p-5 shadow-[0_10px_28px_rgba(43,38,35,0.04)] md:p-6">
      <h2 className="border-b border-cocoa/10 pb-4 font-display text-xl uppercase text-maroon">
        hang tags
      </h2>
      <p className="mt-3 text-sm text-charcoal/60">
        Pick which tags to print and how many copies of each — size, MRP,
        HSN 6211, and a Code 128 barcode from the SKU. Quantity
        defaults to current stock. Feed the PDF into your label printer with
        the small-label roll.
      </p>

      {sorted.length === 0 ? (
        <p className="mt-4 text-sm text-charcoal/55">
          No tags yet — add a size and a tag above first.
        </p>
      ) : (
        <>
          <div className="mt-4 flex items-center gap-3 text-[11px] font-medium uppercase tracking-[0.16em] text-cocoa">
            <button type="button" onClick={selectAll} className="soft-link">
              select all
            </button>
            <span className="text-cocoa/30">·</span>
            <button type="button" onClick={selectNone} className="soft-link">
              select none
            </button>
          </div>

          <ul className="mt-3 divide-y divide-cocoa/10">
            {sorted.map((v) => (
              <li key={v.id} className="flex items-center gap-3 py-2.5">
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                  <input
                    type="checkbox"
                    checked={Boolean(selected[v.id])}
                    onChange={() => toggle(v.id)}
                    className="h-4 w-4 shrink-0 accent-cocoa"
                    aria-label={`select tag ${v.sku}`}
                  />
                  <div className="min-w-0 flex-1 text-sm">
                    <span className="text-charcoal">
                      {[v.size, v.color].filter(Boolean).join(" / ") || "—"}
                    </span>
                    <span className="ml-2 font-mono text-xs text-charcoal/50">
                      {v.sku}
                    </span>
                  </div>
                </label>
                <label className="flex items-center gap-1.5 text-xs text-charcoal/60">
                  copies
                  <input
                    inputMode="numeric"
                    value={qtyFor(v)}
                    onChange={(e) =>
                      setQty((q) => ({
                        ...q,
                        [v.id]: e.target.value.replace(/\D/g, ""),
                      }))
                    }
                    className="w-14 rounded-lg border border-cocoa/20 bg-cream px-2 py-1 text-center text-sm text-charcoal outline-none focus:border-cocoa"
                  />
                </label>
              </li>
            ))}
          </ul>

          <button
            type="button"
            onClick={handlePrint}
            disabled={printing || selectedCount === 0}
            className="mt-4 inline-flex items-center gap-2 rounded-full bg-cocoa px-5 py-2.5 text-[11px] font-medium uppercase tracking-[0.18em] text-cream shadow-[0_10px_28px_rgba(140,106,90,0.22)] transition duration-500 hover:bg-cocoa/90 disabled:opacity-50"
          >
            <Printer className="h-3.5 w-3.5" aria-hidden="true" />
            {printing
              ? "generating…"
              : `print ${selectedCount || ""} selected`.trim()}
          </button>
          {error ? (
            <p className="mt-2 text-xs text-burnt-red">{error}</p>
          ) : null}
        </>
      )}
    </section>
  );
}
