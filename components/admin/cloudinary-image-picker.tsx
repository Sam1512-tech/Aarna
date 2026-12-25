"use client";

import { useRef, useState } from "react";
import { ImagePlus, Loader2, Trash2, RefreshCw } from "lucide-react";
import {
  isWidgetConfigured,
  openCloudinaryWidget,
} from "@/lib/cloudinary/widget-client";
import { MAX_PICTURES_AT_ONCE, addInTurn } from "@/lib/images/add-in-turn";
import { MAX_ORIGINAL_BYTES } from "@/lib/images/prepare-upload";

const ACCEPT = "image/jpeg,image/png,image/webp,image/avif";

/**
 * Upload contract every admin image-picker instance takes. Points at a
 * signed Cloudinary upload endpoint (`uploadAdminImage` in
 * `lib/cloudinary/upload-client.ts`, backed by `/api/admin/uploads/image`)
 * and must return `{ url: string }` — the final Cloudinary URL to store on
 * whatever column the caller owns (`categories.imageUrl`, `banners.imageUrl`,
 * `collections.heroImageUrl`, `product_images.url`, …).
 */
export type UploadImageFn = (file: File) => Promise<{ url: string }>;

export interface CloudinaryImagePickerProps {
  /** Currently-saved URL. `null` when there's no image yet. */
  value: string | null;
  /** May save the picture itself: it's awaited, and an error it throws is shown here. */
  onChange: (url: string | null) => void | Promise<void>;
  uploadImage: UploadImageFn;
  /**
   * Lets several pictures be picked at once (add-mode only, `value={null}`).
   * They're uploaded and handed to `onChange` one after the other, in the order
   * the browser lists them.
   */
  multiple?: boolean;
  /** Called when adding starts and ends, for callers that hold other controls meanwhile. */
  onStart?: () => void;
  onDone?: (allAdded: boolean) => void;
  /**
   * Aspect ratio to preview/crop at, as `"width/height"` (e.g. `"4/5"`,
   * `"12/5"`, `"1/1"`). Applied as a real CSS `aspect-ratio` (not a Tailwind
   * class) so callers aren't limited to a hardcoded set of ratios — every
   * resource that uses this picker has a different natural shape (category
   * tiles are 4:5 portrait, banners are ~12:5 wide, product photos are 4:5).
   * Also passed to the Cloudinary widget as the crop guide.
   */
  aspect?: string;
  label?: string;
  hint?: string;
  /** Cloudinary folder for widget + server uploads, e.g. "aarna/banners". */
  folder?: string;
}

/**
 * Single-image picker shared by every admin form that stores a Cloudinary
 * image URL: category tiles, banner desktop/mobile images, collection hero
 * images, and (in "always empty" add-mode — pass `value={null}` and handle
 * persistence in `onChange`) the images added to a product's gallery, several at
 * a time with `multiple`. Handles
 * upload, preview, replace, and remove. Pure presentation — every
 * side-effect goes through props.
 *
 * Typical wiring:
 *
 *   <CloudinaryImagePicker
 *     value={banner.imageUrl}
 *     onChange={(url) => setImageUrl(url ?? "")}
 *     uploadImage={(file) => uploadAdminImage(file, "aarna/banners")}
 *     aspect="12/5"
 *   />
 */
export function CloudinaryImagePicker({
  value,
  onChange,
  uploadImage,
  multiple = false,
  onStart,
  onDone,
  aspect = "4/5",
  label = "Image",
  hint,
  folder = "aarna/admin",
}: CloudinaryImagePickerProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [errors, setErrors] = useState<string[]>([]);
  // Which picture of how many is being added; null when nothing is.
  const [progress, setProgress] = useState<{ position: number; total: number } | null>(null);
  const pending = progress !== null;

  const [aw, ah] = aspect.split("/").map(Number);
  const aspectStyle =
    Number.isFinite(aw) && Number.isFinite(ah) && aw > 0 && ah > 0
      ? { aspectRatio: `${aw} / ${ah}` }
      : undefined;

  /**
   * Try the Cloudinary Upload Widget first (branded UI, drag-drop, URL
   * paste, camera, library browse). Falls back to the OS file picker if:
   *   - Env vars aren't set (widget not configured for this deploy)
   *   - The widget script fails to load (network blocked, etc.)
   *   - The widget throws mid-upload
   * The native fallback still uploads to Cloudinary via the server route
   * — no path leaves images off Cloudinary.
   */
  async function pick() {
    setErrors([]);
    if (!isWidgetConfigured()) {
      inputRef.current?.click();
      return;
    }
    let result: Awaited<ReturnType<typeof openCloudinaryWidget>>;
    try {
      const cropAspectRatio = aspect.replace("/", ":");
      result = await openCloudinaryWidget({
        folder,
        cropAspectRatio,
        showBrowse: true,
      });
    } catch (err) {
      console.warn("[cloudinary-image-picker] widget failed, falling back", err);
      inputRef.current?.click();
      return;
    }
    if (result) {
      const { url } = result;
      await addAll([{ name: "Picture" }], () => onChange(url));
    }
  }

  async function addAll<T extends { name: string }>(
    pictures: T[],
    add: (picture: T) => Promise<void> | void,
  ) {
    setErrors([]);
    onStart?.();
    const problems = await addInTurn(pictures, add, (position) =>
      setProgress({ position, total: pictures.length }),
    );
    setProgress(null);
    setErrors(problems);
    onDone?.(problems.length === 0);
  }

  function handleFiles(files: File[]) {
    if (files.length === 0) return;
    if (files.length > MAX_PICTURES_AT_ONCE) {
      setErrors([`Pick ${MAX_PICTURES_AT_ONCE} images or fewer at a time`]);
      return;
    }
    void addAll(files, async (file) => {
      if (!ACCEPT.includes(file.type)) {
        throw new Error("Please pick a JPG, PNG, WEBP, or AVIF image");
      }
      // Anything bigger than ~3.5 MB is shrunk in the browser before upload
      // (uploadAdminImage), so this only stops an absurdly large original.
      if (file.size > MAX_ORIGINAL_BYTES) {
        throw new Error(`${file.name} is over 30 MB`);
      }
      const { url } = await uploadImage(file);
      await onChange(url);
    });
  }

  function clear() {
    setErrors([]);
    void onChange(null);
  }

  return (
    <div>
      <div className="flex items-baseline justify-between">
        <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-charcoal/55">
          {label}
        </p>
        {value ? (
          <div className="flex items-center gap-3 text-[10px] uppercase tracking-[0.14em]">
            <button
              type="button"
              onClick={pick}
              disabled={pending}
              className="inline-flex min-h-10 items-center gap-1 rounded-md px-2 py-2 text-cocoa transition hover:text-maroon disabled:opacity-50"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              replace
            </button>
            <button
              type="button"
              onClick={clear}
              disabled={pending}
              className="inline-flex min-h-10 items-center gap-1 rounded-md px-2 py-2 text-burnt-red transition hover:text-burnt-red/80 disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              remove
            </button>
          </div>
        ) : null}
      </div>
      {hint ? (
        <p className="mt-1 text-xs leading-5 text-charcoal/60">{hint}</p>
      ) : null}

      <div
        style={aspectStyle}
        className="relative mt-3 w-full max-w-xs overflow-hidden rounded-2xl border border-cocoa/16 bg-cocoa/4"
      >
        {value ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={value}
              alt={label}
              className="h-full w-full object-cover"
            />
            {pending ? (
              <div className="absolute inset-0 flex items-center justify-center bg-charcoal/40 backdrop-blur-sm">
                <Loader2
                  className="h-6 w-6 animate-spin text-cream"
                  aria-hidden="true"
                />
              </div>
            ) : null}
          </>
        ) : (
          <button
            type="button"
            onClick={pick}
            disabled={pending}
            className="flex h-full w-full flex-col items-center justify-center gap-2 border border-dashed border-cocoa/25 bg-cream text-cocoa transition duration-500 hover:border-cocoa hover:bg-cocoa/6 disabled:cursor-wait disabled:opacity-50"
          >
            {progress ? (
              <>
                <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
                {progress.total > 1 ? (
                  <span className="text-[11px] uppercase tracking-[0.18em]">
                    {`adding ${progress.position} of ${progress.total}…`}
                  </span>
                ) : null}
              </>
            ) : (
              <>
                <ImagePlus className="h-6 w-6" aria-hidden="true" />
                <span className="text-[11px] uppercase tracking-[0.18em]">
                  {multiple ? "add images" : "add image"}
                </span>
              </>
            )}
          </button>
        )}
      </div>

      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        multiple={multiple}
        hidden
        onChange={(e) => {
          // Copied first: clearing the input empties its own list.
          handleFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />

      {errors.length > 0 ? (
        <div className="mt-2 space-y-1 text-xs text-burnt-red">
          {errors.map((line, i) => (
            <p key={i} className="break-words">{line}</p>
          ))}
        </div>
      ) : (
        <p className="mt-2 text-[10px] uppercase tracking-[0.14em] text-charcoal/40">
          JPG · PNG · WEBP · AVIF · big photos are resized for you · portrait works best
        </p>
      )}
    </div>
  );
}
