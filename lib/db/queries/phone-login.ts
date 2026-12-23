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
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Which customer has VERIFIED this mobile number — or null if nobody has?
 *
 * A number belongs to an account only because someone proved they hold it: they
 * typed the SMS code and then proved the account's email with a code mailed to
 * it (lib/actions/phone-email-link.ts), or typed an SMS code while signed in
 * (lib/actions/phone-link.ts). That is the ONLY thing that counts.
 *
 * Deliberately NOT used: the phone on an order, the profile or an address. Those
 * are typed in with no proof — a gift recipient's number, a relative's, or one a
 * carrier later re-issues sits on an order without its holder having anything to
 * do with the account. Treating them as a key would let those people sign in as
 * the buyer.
 *
 * `customer_verified_phones.phone` is UNIQUE, so there is at most one owner —
 * the number moves to whoever proves it most recently (see saveVerifiedPhone).
 */
export async function findCustomerIdByPhone(phone: string): Promise<string | null> {
  const rows = (await db.execute(sql`
    SELECT customer_id::text AS id
    FROM customer_verified_phones
    WHERE phone = ${phone}
    LIMIT 1
  `)) as unknown as Rows<{ id: string }>;
  return rows[0]?.id ?? null;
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
export async function consumeLoginCode(
  id: string,
  exec: Pick<Tx, "execute"> = db,
): Promise<boolean> {
  const rows = (await exec.execute(sql`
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

/** The number this customer has verified, or null. */
export async function getVerifiedPhone(customerId: string): Promise<string | null> {
  const rows = (await db.execute(sql`
    SELECT phone FROM customer_verified_phones WHERE customer_id = ${customerId}::uuid
  `)) as unknown as Rows<{ phone: string }>;
  return rows[0]?.phone ?? null;
}

/** The account a number was just taken from — who to tell about it. */
export interface PreviousPhoneOwner {
  email: string;
  fullName: string | null;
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
 * Returns that previous account, or null if the number wasn't anyone else's. The
 * caller passes it to notifyPhoneMoved (lib/auth/phone-moved.ts) so its owner is
 * told. It comes from the DELETE itself, not a separate read, so a move is
 * reported exactly once however many requests race.
 *
 * Done in one transaction under a per-number advisory lock, so two accounts
 * finishing verification of the same number at the same instant are processed
 * one after the other — the later proof wins — instead of one of them hitting
 * the UNIQUE(phone) constraint. (The constraint remains the backstop: if it
 * ever fires anyway the error surfaces, and the caller reports a generic error.)
 */
export async function saveVerifiedPhone(
  customerId: string,
  phone: string,
): Promise<PreviousPhoneOwner | null> {
  return db.transaction((tx) => saveVerifiedPhoneIn(tx, customerId, phone));
}

/**
 * Uses up the SMS code and saves the number together, or neither: if the save
 * fails the same code still works, instead of the customer having to pay for
 * another text. "used" = the code had already been redeemed.
 */
export async function redeemCodeAndSavePhone(
  codeId: string,
  customerId: string,
  phone: string,
): Promise<"used" | { previous: PreviousPhoneOwner | null }> {
  return db.transaction(async (tx) => {
    if (!(await consumeLoginCode(codeId, tx))) return "used" as const;
    return { previous: await saveVerifiedPhoneIn(tx, customerId, phone) };
  });
}

async function saveVerifiedPhoneIn(
  tx: Tx,
  customerId: string,
  phone: string,
): Promise<PreviousPhoneOwner | null> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`phone-verified:${phone}`}))`);
  const released = (await tx.execute(sql`
    DELETE FROM customer_verified_phones AS v
    USING customers AS c
    WHERE v.phone = ${phone} AND v.customer_id <> ${customerId}::uuid AND c.id = v.customer_id
    RETURNING c.email, c.full_name
  `)) as unknown as Rows<{ email: string; full_name: string | null }>;
  await tx.execute(sql`
    INSERT INTO customer_verified_phones (customer_id, phone)
    VALUES (${customerId}::uuid, ${phone})
    ON CONFLICT (customer_id) DO UPDATE SET phone = EXCLUDED.phone, verified_at = now()
  `);
  const previous = released[0];
  return previous ? { email: previous.email, fullName: previous.full_name } : null;
}

/** Removes the customer's verified number. Returns whether there was one. */
export async function removeVerifiedPhone(customerId: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    DELETE FROM customer_verified_phones WHERE customer_id = ${customerId}::uuid
    RETURNING customer_id
  `)) as unknown as Rows<{ customer_id: string }>;
  return rows.length > 0;
}
