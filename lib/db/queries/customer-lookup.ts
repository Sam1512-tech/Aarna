/**
 * Finds the `customers` row that belongs to a signed-in Supabase user.
 *
 * Normally that is the row whose id equals the auth user's id. But a number of
 * real customers have a row whose id was NEVER an auth user: `signup()` used to
 * mirror the throw-away user Supabase returns when the email is already
 * registered (see the guard there), so the row got a made-up id while the real
 * auth account — same email — had a different one. For those people the lookup
 * by id found nothing, the self-heal insert hit the unique email and did
 * nothing, and they were "signed in" but treated as signed out everywhere
 * (account and checkout bounced them to /login).
 *
 * So when there is no row for the id, fall back to the row for the same email —
 * but ONLY when Supabase says the email is confirmed (a session for an
 * unconfirmed address must never be handed someone else's row). Supabase keeps
 * emails unique across auth users, so this can never match another live
 * account's row. The row is returned as it is (its own id, which is what its
 * orders, addresses and wishlist hang off); nothing is rewritten.
 *
 * A plain module, not a "use server" one: exporting it from there would make it
 * callable from the browser with any id.
 */
import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/lib/db";

const { customers } = schema;

export type CustomerRow = typeof customers.$inferSelect;

export interface AuthUserForLookup {
  id: string;
  email?: string | null;
  email_confirmed_at?: string | null;
}

export async function findCustomerForAuthUser(
  user: AuthUserForLookup,
): Promise<CustomerRow | null> {
  const [byId] = await db.select().from(customers).where(eq(customers.id, user.id)).limit(1);
  if (byId) return byId;

  const email = user.email?.trim().toLowerCase();
  if (!email || !user.email_confirmed_at) return null;

  const [byEmail] = await db
    .select()
    .from(customers)
    .where(sql`lower(${customers.email}) = ${email}`)
    .limit(1);
  return byEmail ?? null;
}
