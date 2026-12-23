/**
 * Only the fields that differ from what was loaded. A form left open in one tab
 * must not write old values back over what was changed since.
 */
export function changedFields<T extends object>(loaded: T, edited: T): Partial<T> {
  const changed: Partial<T> = {};
  for (const key of Object.keys(edited) as (keyof T)[]) {
    if (edited[key] !== loaded[key]) changed[key] = edited[key];
  }
  return changed;
}
