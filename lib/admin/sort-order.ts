export interface SortedItem {
  id: string;
  sortOrder: number;
}

/**
 * The whole list numbered 0, 1, 2… after moving one row to where another is.
 * Swapping just the two rows' numbers does nothing when both hold the same
 * number, which is how rows that were all saved as 0 got stuck.
 */
export function moveInOrder(ids: string[], from: number, to: number): SortedItem[] {
  const next = [...ids];
  next.splice(to, 0, ...next.splice(from, 1));
  return next.map((id, sortOrder) => ({ id, sortOrder }));
}

/**
 * The number typed in a "Sort order" box. Left blank it is undefined, so a new
 * row goes to the end and an existing one stays where it is.
 */
export function parseSortOrder(text: string): number | undefined {
  const n = Number.parseInt(text, 10);
  return Number.isNaN(n) ? undefined : n;
}
