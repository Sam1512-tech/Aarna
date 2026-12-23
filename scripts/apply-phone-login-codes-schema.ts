/**
 * Additive schema migration for mobile-number (SMS OTP) login.
 *
 * Not run via `drizzle-kit push` — see the "db:push is not safe to run
 * blindly" gotcha in CLAUDE.md. This only ever CREATES one brand-new table
 * (and its index) — nothing existing is touched, and it is safe to re-run.
 *
 * Adds:
 *   - phone_login_codes (id, phone, code_hash, attempts, expires_at,
 *     consumed_at, created_at) + an index on (phone, created_at)
 *   - RLS enabled (default-deny — only the Drizzle owner role touches it,
 *     same as every other table in lib/db/rls.sql)
 *
 * Run this BEFORE the code that uses it is deployed: the daily cron cleanup
 * deletes from this table, so deploying first would make that step error.
 * The old code ignores a table it doesn't know about.
 *
 * Usage: npx tsx scripts/apply-phone-login-codes-schema.ts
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

  console.log("Creating phone_login_codes table (if missing)...");
  await sql`
    CREATE TABLE IF NOT EXISTS phone_login_codes (
      id uuid PRIMARY KEY,
      phone varchar(10) NOT NULL,
      code_hash varchar(64) NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS phone_login_codes_phone_created_idx
    ON phone_login_codes (phone, created_at)
  `;

  console.log("Enabling RLS (default-deny)...");
  await sql`ALTER TABLE public.phone_login_codes ENABLE ROW LEVEL SECURITY`;

  const check = await sql<{ rowsecurity: boolean }[]>`
    SELECT rowsecurity FROM pg_tables
    WHERE schemaname = 'public' AND tablename = 'phone_login_codes'`;
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM phone_login_codes`;
  console.log(`✅ phone_login_codes exists (${n} rows), RLS enabled: ${check[0]?.rowsecurity}`);

  await sql.end();
}

main().catch((err) => {
  console.error("❌ apply-phone-login-codes-schema failed:", err);
  process.exit(1);
});
