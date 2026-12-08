/**
 * Additive schema migration for "add your mobile number to your account"
 * (lets a customer who has never ordered sign in with their number).
 *
 * Not run via `drizzle-kit push` — see the "db:push is not safe to run
 * blindly" gotcha in CLAUDE.md. This only ever CREATES one brand-new table —
 * nothing existing is touched, and it is safe to re-run.
 *
 * Adds:
 *   - customer_verified_phones (customer_id PK → customers(id) ON DELETE
 *     CASCADE, phone UNIQUE, verified_at)
 *   - RLS enabled (default-deny — only the Drizzle owner role touches it,
 *     same as every other table in lib/db/rls.sql)
 *
 * Run this BEFORE the code that uses it is deployed. Nothing reads the table
 * unless PHONE_LOGIN_ENABLED=true, so an early run is harmless and a late run
 * would only matter once the feature is switched on.
 *
 * Usage: npx tsx scripts/apply-customer-verified-phones-schema.ts
 */
import { config } from "dotenv";
config({ path: ".env.local" });

import postgres from "postgres";

async function connect(): Promise<ReturnType<typeof postgres>> {
  const direct = process.env.DIRECT_URL;
  if (direct) {
    const sql = postgres(direct, { prepare: false, connect_timeout: 8 });
    try {
      await sql`select 1`;
      console.log("🔌 Connected via DIRECT_URL.");
      return sql;
    } catch (err) {
      console.warn(
        `⚠️  DIRECT_URL unreachable (${(err as Error).message}) — falling back to DATABASE_URL (pooler).`,
      );
      await sql.end({ timeout: 1 }).catch(() => {});
    }
  }
  const pooled = process.env.DATABASE_URL;
  if (!pooled) {
    console.error("❌ Neither DIRECT_URL nor DATABASE_URL is reachable/set.");
    process.exit(1);
  }
  const sql = postgres(pooled!, { prepare: false, connect_timeout: 8 });
  console.log("🔌 Connected via DATABASE_URL (pooler).");
  return sql;
}

async function main() {
  const sql = await connect();

  console.log("Creating customer_verified_phones table (if missing)...");
  await sql`
    CREATE TABLE IF NOT EXISTS customer_verified_phones (
      customer_id uuid PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
      phone varchar(10) NOT NULL UNIQUE,
      verified_at timestamptz NOT NULL DEFAULT now()
    )
  `;

  console.log("Enabling RLS (default-deny)...");
  await sql`ALTER TABLE public.customer_verified_phones ENABLE ROW LEVEL SECURITY`;

  const check = await sql<{ rowsecurity: boolean }[]>`
    SELECT rowsecurity FROM pg_tables
    WHERE schemaname = 'public' AND tablename = 'customer_verified_phones'`;
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM customer_verified_phones`;
  console.log(`✅ customer_verified_phones exists (${n} rows), RLS enabled: ${check[0]?.rowsecurity}`);

  await sql.end();
}

main().catch((err) => {
  console.error("❌ apply-customer-verified-phones-schema failed:", err);
  process.exit(1);
});
