/**
 * Text matching for the search page. Plain functions so they can be tested
 * without a browser (components/storefront/search-view.tsx uses them).
 */

/**
 * The words someone typed, lowercased. Anything that isn't a letter, a digit or
 * a vowel sign (so Indian scripts stay whole) only separates words — extra
 * spaces, commas and full stops never matter.
 */
export function searchWords(query: string): string[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u);
  return [...new Set(words.filter(Boolean))];
}

/**
 * True when every word appears somewhere in the given texts, in any order.
 * "black dress" finds "Black Aura Dress"; each word may come from a different
 * text (title, fabric, category name). No words means no match.
 */
export function matchesSearch(
  words: string[],
  ...texts: Array<string | null | undefined>
): boolean {
  const all = texts.filter(Boolean).join(" ").toLowerCase();
  return words.length > 0 && words.every((word) => all.includes(word));
}

/** Splits a text into the parts that match a searched word and those that don't. */
export function highlightParts(
  text: string,
  words: string[],
): Array<{ text: string; match: boolean }> {
  if (words.length === 0) return [{ text, match: false }];
  // Longest first, so "dresses" wins over "dress". Words hold only letters,
  // digits and marks, so nothing needs escaping. The capture group makes
  // split() keep the matches, at every odd position.
  const pattern = [...words].sort((a, b) => b.length - a.length).join("|");
  return text
    .split(new RegExp(`(${pattern})`, "giu"))
    .map((part, i) => ({ text: part, match: i % 2 === 1 }))
    .filter((part) => part.text !== "");
}
