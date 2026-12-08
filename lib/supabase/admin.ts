import { createClient } from "@supabase/supabase-js";

/**
 * Supabase client with the SERVICE-ROLE key — it bypasses Row Level Security
 * and can act as any user. Server-only: the key has no NEXT_PUBLIC_ prefix so
 * Next never ships it to the browser, and this module must only ever be
 * imported from server actions / route handlers / server modules.
 *
 * Today it is used for exactly one purpose: mobile-number login
 * (lib/actions/phone-auth.ts) — looking up an auth user and minting the
 * one-time sign-in token that becomes their session. Keep it that narrow;
 * reach for the normal server client (lib/supabase/server.ts) for anything a
 * signed-in customer does.
 */
export function createSupabaseAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    throw new Error("Supabase admin client needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}
