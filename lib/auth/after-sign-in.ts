import { db, schema } from "@/lib/db";
import { mergeGuestCartOnLogin } from "@/lib/actions/cart";

/**
 * What every sign-in that lands on a link (Google, a confirmation email, a
 * password reset) still has to do once the session exists: make sure the person
 * has a customers row, and bring over the bag they filled while signed out.
 *
 * A first-time Google customer has no row until this runs. Neither step may
 * break the sign-in — the session cookie is already set, and
 * getCurrentCustomer() creates a missing row on the next page load.
 */
export async function afterSignIn(user: {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db
      .insert(schema.customers)
      .values({
        id: user.id,
        email: user.email ?? "",
        fullName: (user.user_metadata?.full_name as string) ?? "",
      })
      .onConflictDoNothing();
  } catch (err) {
    console.error("[auth] customers mirror failed (self-heals on next load):", err);
  }

  await mergeGuestCartOnLogin().catch(() => undefined);
}
