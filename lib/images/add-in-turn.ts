/** Most pictures one pick may add: there is no stop button, and each upload costs Cloudinary credits. */
export const MAX_PICTURES_AT_ONCE = 10;

/**
 * Adds the picked pictures one after the other, so they end up in the order
 * they were given in (a product's first picture is its main one). One that can't be
 * added doesn't stop the rest. Returns what to tell the admin, one line each:
 * nothing if all were added, only the reason if a single picture was picked.
 */
export async function addInTurn<T extends { name: string }>(
  pictures: T[],
  add: (picture: T) => Promise<void> | void,
  onStart: (position: number) => void,
): Promise<string[]> {
  const failed: { name: string; reason: string }[] = [];
  for (const [i, picture] of pictures.entries()) {
    onStart(i + 1);
    try {
      await add(picture);
    } catch (err) {
      failed.push({
        name: picture.name,
        reason: err instanceof Error ? err.message : "Upload failed — try again",
      });
    }
  }

  if (pictures.length === 1) return failed.map((f) => f.reason);
  if (failed.length === 0) return [];
  return [
    `${failed.length} of ${pictures.length} images ${failed.length === 1 ? "wasn't" : "weren't"} added:`,
    ...failed.map((f) => `${f.name}: ${f.reason}`),
  ];
}
