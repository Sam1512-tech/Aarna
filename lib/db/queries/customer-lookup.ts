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
 * but ONLY when
 *   - Supabase says the email is confirmed (a session for an unconfirmed address
 *     must never be handed someone else's row), AND
 *   - the row is an ORPHAN: its id is not any live auth user's id. A row that
 *     belongs to a live account (say that account changed its email, or the
 *     mailbox was recycled) is never handed to a second account.
 * The row is returned as it is (its own id, which is what its orders, addresses
 * and wishlist hang off); nothing is rewritten.
 *
 * Reading `auth.users` needs the database role the app already connects with
 * (checked read-only on Dec 23, 2026). Rows made by the old signup() bug carry
 * whatever name / phone / WhatsApp choice the person who called signup() typed,
 * and the real owner inherits them — they can edit them in Profile.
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
    .where(
      sql`lower(${customers.email}) = ${email}
        AND NOT EXISTS (SELECT 1 FROM auth.users au WHERE au.id = ${customers.id})`,
    )
    .orderBy(customers.createdAt)
    .limit(1);
  return byEmail ?? null;
}
