import { unstable_rethrow } from "next/navigation";

/**
 * For an admin page's reads: `await getThings().catch(loadFailed("things"))`
 * gives null when the read fails, so the page can say it couldn't load instead
 * of looking empty.
 */
export function loadFailed(what: string) {
  return (err: unknown): null => {
    unstable_rethrow(err); // Next's own redirects and notFound() pass through
    console.error(`[studio] couldn't load ${what}`, err);
    return null;
  };
}
