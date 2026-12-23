/**
 * Validates a client-supplied redirect target is a same-origin relative
 * path, safe to pass to NextResponse.redirect(new URL(path, origin)) or a
 * client-side router.push(path). Used after auth flows (email verification,
 * OAuth, magic links) where the `next`/`redirect` query param comes from an
 * attacker-controlled URL, not anything the app itself generated.
 *
 * A leading "//" is an explicit protocol-relative redirect and was already
 * rejected everywhere this ran. A leading "/\" is a less obvious bypass of
 * that exact check: the WHATWG URL parser normalizes a backslash to a
 * forward slash for http(s) schemes, so "/\evil.com" resolves to
 * "https://evil.com/" once passed through `new URL(path, origin)` —
 * verified directly, not just read. Rejecting any backslash anywhere in the
 * value closes this without narrowing what a legitimate internal path ever
 * needs to contain (none of this app's routes use one).
 *
 * The same parser also silently REMOVES tabs and line breaks, so
 * "/<tab>/evil.com" (?next=/%09/evil.com) is read as "//evil.com" — off-site
 * again. Rather than chase one character at a time, the value is resolved the
 * way a browser would and must stay on the same origin; control characters are
 * refused outright, and so is a path that resolves to "//…" ("/.//evil.com"),
 * which would become protocol-relative if it were ever reused as a link.
 */
const PLACEHOLDER_ORIGIN = "https://same-origin.invalid";

export function safeRedirectPath(
  next: string | null | undefined,
  fallback: string,
): string {
  if (!next || !next.startsWith("/")) return fallback;
  if (/[\u0000-\u001f\u007f\\]/.test(next)) return fallback;
  try {
    const resolved = new URL(next, PLACEHOLDER_ORIGIN);
    if (resolved.origin !== PLACEHOLDER_ORIGIN) return fallback;
    if (resolved.pathname.startsWith("//")) return fallback;
  } catch {
    return fallback;
  }
  return next;
}
