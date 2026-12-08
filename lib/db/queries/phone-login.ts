/**
 * Database side of mobile-number (SMS OTP) login. Everything here is a small,
 * single-purpose query so the rules that matter — who a number belongs to, and
 * how a code can be used — are visible and individually testable. The
 * orchestration (rate limits, SMS, session) is in lib/actions/phone-auth.ts.
 */
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { PHONE_OTP_MAX_ATTEMPTS } from "@/lib/auth/phone";

type Rows<T> = T[];

/**
 * Which customers does this mobile number belong to?
 *
 * A number counts as "theirs" ONLY if it is the phone on a PAID order they
 * placed (paid, partially refunded or refunded — i.e. money was really taken,
 * and for cash-on-delivery the courier really delivered and collected). That
 * is deliberate: the other places a number can live — the profile field and
 * saved addresses — are typed in by the signed-in customer with no
 * verification, so anyone with a free account could "attach" a stranger's
 * number to it and make us text that stranger. A paid order costs real money,
 * which is what bounds both the SMS spend and the harassment risk.
 * `cod_pending` (a cash-on-delivery order nobody has paid for or even
 * received yet) is excluded for the same reason, as are failed/pending orders.
 *
 * Only a well-formed Indian mobile is ever considered: after stripping
 * everything but digits, the stored value must be exactly 10 digits starting
 * 6–9, optionally preceded by "0" or "91" — the same rule as
 * `normalizeIndianMobile`. A landline ("080 2345 6789"), a foreign number or a
 * mistyped extra digit never matches by accident of its last 10 digits.
 *
 * The other way a number becomes someone's is `customer_verified_phones`: the
 * customer proved they hold it by typing an SMS code while signed in (that is
 * how a visitor who has never ordered gets mobile sign-in). That is strictly
 * stronger evidence than a number typed on an order, so when a verified row
 * exists it WINS outright and the order history is not consulted — the current
 * holder of a number (it may have been recycled by the operator) is the account
 * that gets the sign-in code, and a shared family number stops being ambiguous
 * the moment one of them verifies it. The table's UNIQUE(phone) means at most
 * one verified owner (and moves to whoever proves the number most recently —
 * see saveVerifiedPhone).
 *
 * Returns DISTINCT customer ids. The caller treats 0 as "no account", exactly 1
 * as the match, and 2+ as ambiguous (a family sharing one number) — it must
 * never guess between them.
 */
export async function findCustomerIdsByPhone(phone: string): Promise<string[]> {
  let verified: Rows<{ id: string }> = [];
  try {
    verified = (await db.execute(sql`
      SELECT customer_id::text AS id
      FROM customer_verified_phones
      WHERE phone = ${phone}
    `)) as unknown as Rows<{ id: string }>;
  } catch (err) {
    // The table is created by a one-off script. If the feature is switched on
    // before that has run, sign-in by an ORDER number must keep working — so
    // "table doesn't exist yet" (Postgres 42P01) means "nobody has verified a
    // number", exactly as an empty table would. Any other error is a real
    // outage and still surfaces.
    if (!isUndefinedTable(err)) throw err;
  }
  if (verified.length > 0) return verified.map((r) => r.id);

  const rows = (await db.execute(sql`
    SELECT DISTINCT o.customer_id::text AS id
    FROM orders o
    WHERE o.customer_id IS NOT NULL
      AND o.payment_status IN ('paid', 'partially_refunded', 'refunded')
      AND regexp_replace(o.phone, '[^0-9]', '', 'g') ~ '^(0|91)?[6-9][0-9]{9}$'
      AND right(regexp_replace(o.phone, '[^0-9]', '', 'g'), 10) = ${phone}
  `)) as unknown as Rows<{ id: string }>;
  return rows.map((r) => r.id);
}

/** True if this auth user / email belongs to an admin (admins use email or Google, never SMS). */
export async function isAdminAccount(authUserId: string, email: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    SELECT 1 AS hit FROM admins
    WHERE id = ${authUserId}::uuid OR lower(email) = lower(${email})
    LIMIT 1
  `)) as unknown as Rows<{ hit: number }>;
  return rows.length > 0;
}

/**
 * Issues a new code for a number — unless one was issued less than
 * `cooldownSeconds` ago — atomically: it retires every still-open older code
 * (so only the newest SMS ever works) and inserts the new one.
 *
 * Concurrent requests for the same number are serialised on an advisory lock
 * and the cooldown is checked INSIDE that lock, so two simultaneous taps can't
 * both pass the check and leave the customer with two live codes (only the
 * newer would work, and the SMS they typed would be "wrong"). The cooldown is
 * measured on the database clock.
 */
export async function issueLoginCode(input: {
  id: string;
  phone: string;
  codeHash: string;
  ttlMinutes: number;
  cooldownSeconds: number;
}): Promise<"issued" | "cooldown"> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`phone-login:${input.phone}`}))`);
    const recent = (await tx.execute(sql`
      SELECT 1 AS hit FROM phone_login_codes
      WHERE phone = ${input.phone}
        AND created_at > now() - make_interval(secs => ${input.cooldownSeconds}::float8)
      LIMIT 1
    `)) as unknown as Rows<{ hit: number }>;
    if (recent.length > 0) return "cooldown" as const;

    await tx.execute(sql`
      UPDATE phone_login_codes SET consumed_at = now()
      WHERE phone = ${input.phone} AND consumed_at IS NULL
    `);
    await tx.execute(sql`
      INSERT INTO phone_login_codes (id, phone, code_hash, expires_at)
      VALUES (${input.id}::uuid, ${input.phone}, ${input.codeHash},
              now() + make_interval(mins => ${input.ttlMinutes}))
    `);
    return "issued" as const;
  });
}

/** Retires a code that never reached the customer (the SMS send failed). */
export async function voidLoginCode(id: string): Promise<void> {
  await db.execute(sql`
    UPDATE phone_login_codes SET consumed_at = now() WHERE id = ${id}::uuid AND consumed_at IS NULL
  `);
}

export interface ClaimedCode {
  id: string;
  codeHash: string;
}

/**
 * Spends ONE guess against the newest still-open code for this number, and
 * hands it back so the caller can compare. Returns null if there is no open
 * code (none issued, expired, already used, or already guessed at too often).
 *
 * The attempt is counted BEFORE the comparison, in a single atomic UPDATE, so
 * concurrent guesses can't all slip in under the cap — at most
 * PHONE_OTP_MAX_ATTEMPTS comparisons ever happen against one code, however
 * the requests interleave.
 */
export async function claimLoginCodeAttempt(phone: string): Promise<ClaimedCode | null> {
  const rows = (await db.execute(sql`
    UPDATE phone_login_codes SET attempts = attempts + 1
    WHERE id = (
      SELECT id FROM phone_login_codes
      WHERE phone = ${phone} AND consumed_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1
    )
      AND consumed_at IS NULL AND expires_at > now()
      AND attempts < ${PHONE_OTP_MAX_ATTEMPTS}
    RETURNING id::text AS id, code_hash AS "codeHash"
  `)) as unknown as Rows<ClaimedCode>;
  return rows[0] ?? null;
}

/**
 * Marks a code used. Returns false if someone else already used it — so two
 * simultaneous correct submissions can't both sign in on one code.
 */
export async function consumeLoginCode(id: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    UPDATE phone_login_codes SET consumed_at = now()
    WHERE id = ${id}::uuid AND consumed_at IS NULL AND expires_at > now()
    RETURNING id
  `)) as unknown as Rows<{ id: string }>;
  return rows.length === 1;
}

/** Deletes login codes old enough that nothing can still need them. Called by the daily cron. */
export async function cleanupOldLoginCodes(olderThanHours = 24): Promise<number> {
  const rows = (await db.execute(sql`
    DELETE FROM phone_login_codes
    WHERE created_at < now() - make_interval(hours => ${olderThanHours})
    RETURNING id
  `)) as unknown as Rows<{ id: string }>;
  return rows.length;
}

// ---------------------------------------------------------------------------
// Verified numbers ("add my mobile number to my account")
// ---------------------------------------------------------------------------

function isUndefinedTable(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "42P01" || e?.cause?.code === "42P01";
}

/** The number this customer has verified, or null. */
export async function getVerifiedPhone(customerId: string): Promise<string | null> {
  const rows = (await db.execute(sql`
    SELECT phone FROM customer_verified_phones WHERE customer_id = ${customerId}::uuid
  `)) as unknown as Rows<{ phone: string }>;
  return rows[0]?.phone ?? null;
}

/**
 * Records that this customer holds this number (replacing any number they had
 * verified before) — taking it from any other account that had it.
 *
 * Proving you hold a number RIGHT NOW (typing the SMS code) is the strongest
 * evidence there is, so it outranks an earlier claim: if first-come-first-served
 * were final, a number the operator recycled to a new person could never be
 * claimed by them, and they could instead sign in as its previous owner. The
 * previous account just loses mobile sign-in (it still has email / Google).
 *
 * Done in one transaction under a per-number advisory lock, so two accounts
 * finishing verification of the same number at the same instant are processed
 * one after the other — the later proof wins — instead of one of them hitting
 * the UNIQUE(phone) constraint. (The constraint remains the backstop: if it
 * ever fires anyway the error surfaces, and the caller reports a generic error.)
 */
export async function saveVerifiedPhone(customerId: string, phone: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`phone-verified:${phone}`}))`);
    await tx.execute(sql`
      DELETE FROM customer_verified_phones
      WHERE phone = ${phone} AND customer_id <> ${customerId}::uuid
    `);
    await tx.execute(sql`
      INSERT INTO customer_verified_phones (customer_id, phone)
      VALUES (${customerId}::uuid, ${phone})
      ON CONFLICT (customer_id) DO UPDATE SET phone = EXCLUDED.phone, verified_at = now()
    `);
  });
}

/** Removes the customer's verified number. Returns whether there was one. */
export async function removeVerifiedPhone(customerId: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    DELETE FROM customer_verified_phones WHERE customer_id = ${customerId}::uuid
    RETURNING customer_id
  `)) as unknown as Rows<{ customer_id: string }>;
  return rows.length > 0;
}
