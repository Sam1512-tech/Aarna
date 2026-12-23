/**
 * One-time data change: "Send order updates over WhatsApp" becomes ON for every
 * customer, except those who unticked it on their most recent order.
 *
 * Until now customers.whatsapp_opt_in started as false and nothing read it, so a
 * false there was never anybody's choice. The only real "no" is the box at
 * checkout (orders.whatsapp_opt_in), so a customer whose latest order has it
 * unticked stays off.
 *
 * Run this BEFORE deploying the code that makes messages follow this setting:
 * the old code ignores it, but with the new code every customer still on false
 * would stop getting order messages.
 *
 * It runs once. When the column's default is already true it stops without
 * changing anything, because by then a false IS somebody's choice.
 *
 * Usage: npx tsx scripts/apply-whatsapp-default-on.ts           (shows the counts only)
 *        npx tsx scripts/apply-whatsapp-default-on.ts --apply   (makes the change)
 */
import { config } from "dotenv";
config({ path: ".env.local" });

import postgres from "postgres";

const APPLY = process.argv.includes("--apply");

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const sql = postgres(url, { prepare: false, max: 1, connect_timeout: 10 });

  try {
    await sql.begin(APPLY ? "read write" : "read only", async (tx) => {
      // Never queue behind a long query on the live site: give up after 3s instead.
      await tx`SET LOCAL lock_timeout = '3s'`;

      const [column] = await tx<{ column_default: string | null }[]>`
        SELECT column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'customers' AND column_name = 'whatsapp_opt_in'`;
      if (column?.column_default !== "false") {
        console.log(`Nothing to do: the default is already ${column?.column_default ?? "missing"}.`);
        return;
      }

      const [before] = await tx<{ on: number; declined: number; turn_on: number }[]>`
        WITH latest AS (
          SELECT DISTINCT ON (customer_id) customer_id, whatsapp_opt_in
          FROM orders WHERE customer_id IS NOT NULL
          ORDER BY customer_id, created_at DESC
        )
        SELECT count(*) FILTER (WHERE c.whatsapp_opt_in)::int AS "on",
               count(*) FILTER (WHERE NOT c.whatsapp_opt_in AND l.whatsapp_opt_in IS FALSE)::int AS declined,
               count(*) FILTER (WHERE NOT c.whatsapp_opt_in AND l.whatsapp_opt_in IS NOT FALSE)::int AS turn_on
        FROM customers c LEFT JOIN latest l ON l.customer_id = c.id`;
      console.log(`Already on: ${before.on}. Said no on their latest order (stay off): ${before.declined}. To turn on: ${before.turn_on}.`);

      if (!APPLY) {
        console.log("Dry run, nothing changed. Add --apply to make the change.");
        return;
      }

      await tx`ALTER TABLE customers ALTER COLUMN whatsapp_opt_in SET DEFAULT true`;
      const changed = await tx`
        UPDATE customers AS c SET whatsapp_opt_in = true
        WHERE NOT c.whatsapp_opt_in
          AND (SELECT o.whatsapp_opt_in FROM orders o WHERE o.customer_id = c.id
               ORDER BY o.created_at DESC LIMIT 1) IS NOT FALSE`;
      // Anything unexpected rolls the whole change back.
      if (changed.count !== before.turn_on) {
        throw new Error(`expected to turn on ${before.turn_on} customers but matched ${changed.count}; rolled back`);
      }
      console.log(`Done: turned on for ${changed.count} customers; new customers now start on.`);
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((err) => {
  console.error("apply-whatsapp-default-on failed, nothing changed:", err.code ?? "", err.message);
  process.exit(1);
});
