import { and, eq, gt, or, sql, type SQL } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import {
  COUNTED_PAYMENT_STATUSES,
  FOURTH_ORDER_PROGRAMME_START,
  FOURTH_ORDER_RANK,
  UNCOUNTED_FULFILLMENT_STATUSES,
  isFourthOrderMilestone,
  type CustomerFilter,
} from "@/lib/loyalty/fourth-order";

const { orders, customers, messageLog } = schema;

/**
 * What these queries need from a database handle — `db` in production, a
 * transaction (that the caller rolls back) when verifying against real data.
 */
export type LoyaltyDb = Pick<typeof db, "execute" | "select">;

/**
 * THE one place the "which orders count, and in what order" rule is written
 * as SQL — the 4th-order badge, the alert email and the Customers page all
 * read through it, so they can never disagree about who has reached 4.
 * lib/loyalty/fourth-order.ts states the rule in words (and owns the status
 * lists used here); change them together.
 *
 *   counted   = paid / partially refunded, and not cancelled / returned.
 *               A COD order also has to be delivered: a customer can pay for
 *               one before it arrives.
 *   rank      = the order in which a customer's counted orders started to
 *               count: COD → when delivered, prepaid → when paid (placed_at).
 *               Ties break on id so the ranking is deterministic.
 *
 * `scope` narrows which customers are ranked (an extra `AND …` on `o`), so a
 * single-order lookup doesn't rank the whole table.
 */
function rankedCountedOrders(scope: SQL | null): SQL {
  const list = (xs: readonly string[]) => sql.join(xs.map((x) => sql`${x}`), sql`, `);
  return sql`
    select q.id, q.customer_id, q.total, q.qualified_at,
           (row_number() over (partition by q.customer_id order by q.qualified_at, q.id))::int as rn
    from (
      select o.id, o.customer_id, o.total,
             coalesce(
               case when o.payment_method = 'cod' then o.delivered_at else o.placed_at end,
               o.placed_at, o.delivered_at, o.created_at
             ) as qualified_at
      from orders o
      where o.customer_id is not null
        and o.payment_status in (${list(COUNTED_PAYMENT_STATUSES)})
        and o.fulfillment_status not in (${list(UNCOUNTED_FULFILLMENT_STATUSES)})
        and (o.payment_method <> 'cod' or o.fulfillment_status = 'delivered')
        ${scope ? sql`and ${scope}` : sql``}
    ) q`;
}

function idList(ids: readonly string[]): SQL {
  return sql.join(ids.map((id) => sql`${id}`), sql`, `);
}

type RankedRow = { id: string; qualified_at: Date | string; rn: number };

/**
 * Of the given orders, the ids that are a customer's 4th counted order (and
 * started counting on/after the programme start). One query for a whole page
 * of the orders list.
 */
export async function getFourthOrderIds(
  orderIds: readonly string[],
  exec: LoyaltyDb = db,
): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const rows = (await exec.execute(sql`
    with ranked as (
      ${rankedCountedOrders(
        sql`o.customer_id in (select customer_id from orders where id in (${idList(orderIds)}))`,
      )}
    )
    select id, qualified_at, rn
    from ranked
    where rn = ${FOURTH_ORDER_RANK} and id in (${idList(orderIds)})
  `)) as unknown as RankedRow[];

  return new Set(rows.filter((r) => isFourthOrderMilestone(r.rn, r.qualified_at)).map((r) => r.id));
}

/**
 * For each of the given customers, how many PIECES they have ordered in total
 * — the sum of quantities over their counted orders (same definition as the
 * 4th-order feature; see lib/loyalty/pieces.ts). A customer with no counted
 * order is simply absent from the map (read it as 0). One query for a whole
 * page of the orders list.
 */
export async function getCustomerPieceCounts(
  customerIds: readonly string[],
  exec: LoyaltyDb = db,
): Promise<Map<string, number>> {
  const ids = [...new Set(customerIds)];
  if (ids.length === 0) return new Map();
  const rows = (await exec.execute(sql`
    with counted as (${rankedCountedOrders(sql`o.customer_id in (${idList(ids)})`)})
    select c.customer_id, coalesce(sum(oi.quantity), 0)::int as pieces
    from counted c
    join order_items oi on oi.order_id = c.id
    group by c.customer_id
  `)) as unknown as { customer_id: string; pieces: number }[];
  return new Map(rows.map((r) => [r.customer_id, Number(r.pieces)]));
}

export interface FourthOrderMilestone {
  orderId: string;
  orderNumber: string;
  customerId: string;
  customerName: string | null;
  email: string;
  phone: string | null;
  total: number;
  paymentMethod: "prepaid" | "cod";
}

/** message_log.template_key of the "4th order" email to the shop owner. */
const FOURTH_ORDER_ALERT = "fourth_order_alert";

/**
 * Called when `orderId` has started to count (paid / COD cash collected): its
 * customer's 4th order, if the shop owner still has to be told about it, or
 * null. Handing it out records it in message_log, so each customer is announced
 * once. The caller then says how the email went (finishFourthOrderAlert).
 *
 * The 4th order needn't be `orderId`. A COD order whose cash is marked days
 * after its delivery is ranked by the delivery, in front of newer orders, and
 * two orders can start to count in the same moment. So this asks "has the
 * customer reached 4, and was that announced?", never "is this one the 4th?".
 */
export async function claimFourthOrderAlert(
  orderId: string,
  toAddress: string,
): Promise<(FourthOrderMilestone & { logId: number }) | null> {
  return db.transaction(async (tx) => {
    const [counted] = await tx
      .select({ customerId: orders.customerId })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1);
    const customerId = counted?.customerId;
    if (!customerId) return null;

    // One at a time per customer: the second then sees what the first recorded.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`fourth-order:${customerId}`}))`);

    const [fourth] = (await tx.execute(sql`
      with ranked as (${rankedCountedOrders(sql`o.customer_id = ${customerId}`)})
      select id, qualified_at, rn from ranked where rn = ${FOURTH_ORDER_RANK}
    `)) as unknown as RankedRow[];
    if (!fourth || !isFourthOrderMilestone(fourth.rn, fourth.qualified_at)) return null;

    // One that failed, or was cut off before its email went out (still "queued"
    // long after), doesn't count: the customer's next order tries again.
    const [told] = await tx
      .select({ id: messageLog.id })
      .from(messageLog)
      .innerJoin(orders, eq(orders.id, messageLog.orderId))
      .where(
        and(
          eq(messageLog.templateKey, FOURTH_ORDER_ALERT),
          or(
            eq(messageLog.status, "sent"),
            and(
              eq(messageLog.status, "queued"),
              gt(messageLog.createdAt, sql`now() - interval '10 minutes'`),
            ),
          ),
          eq(orders.customerId, customerId),
        ),
      )
      .limit(1);
    if (told) return null;

    const [order] = await tx
      .select({
        orderNumber: orders.orderNumber,
        email: orders.email,
        phone: orders.phone,
        total: orders.total,
        paymentMethod: orders.paymentMethod,
      })
      .from(orders)
      .where(eq(orders.id, fourth.id))
      .limit(1);
    const [customer] = await tx
      .select({ fullName: customers.fullName, email: customers.email, phone: customers.phone })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    const [log] = await tx
      .insert(messageLog)
      .values({ channel: "email", toAddress, templateKey: FOURTH_ORDER_ALERT, orderId: fourth.id })
      .returning({ id: messageLog.id });

    return {
      logId: log.id,
      orderId: fourth.id,
      orderNumber: order.orderNumber,
      customerId,
      customerName: customer?.fullName ?? null,
      email: customer?.email ?? order.email,
      phone: customer?.phone ?? order.phone,
      total: order.total,
      paymentMethod: order.paymentMethod,
    };
  });
}

/** Records whether the email claimed above was sent. */
export async function finishFourthOrderAlert(logId: number, sent: boolean): Promise<void> {
  await db
    .update(messageLog)
    .set({ status: sent ? "sent" : "failed", updatedAt: new Date() })
    .where(eq(messageLog.id, logId));
}

export interface CustomerOrderSummary {
  id: string;
  email: string;
  fullName: string | null;
  phone: string | null;
  /** Counted orders (see rankedCountedOrders). */
  orderCount: number;
  /** Sum of those orders' totals minus refunds recorded against them, paise. */
  netSpent: number;
  lastOrderAt: Date | null;
  /** When their 4th counted order started to count; null if not reached 4. */
  fourthOrderAt: Date | null;
}

export interface CustomerOrderSummaryPage {
  items: CustomerOrderSummary[];
  total: number;
  page: number;
  pageSize: number;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/**
 * Customers who have at least one counted order, most orders first, with the
 * numbers Arpitha needs to decide on a coupon. `filter`:
 *   ordered  — everyone with a counted order
 *   one-away — exactly 3 counted orders (their next one is the 4th)
 *   reached  — their 4th counted order started counting on/after the
 *              programme start (customers who passed 4 earlier are left out
 *              on purpose: "start from now")
 */
export async function listCustomerOrderSummaries(opts: {
  filter: CustomerFilter;
  search?: string;
  page: number;
  pageSize: number;
}, exec: LoyaltyDb = db): Promise<CustomerOrderSummaryPage> {
  const page = Math.max(1, opts.page);
  const pageSize = Math.max(1, Math.min(100, opts.pageSize));
  const offset = (page - 1) * pageSize;

  const term = opts.search?.trim();
  const like = term ? `%${escapeLike(term)}%` : null;
  const searchClause = like
    ? sql`where (c.email ilike ${like} or c.full_name ilike ${like} or c.phone ilike ${like})`
    : sql``;

  const havingClause =
    opts.filter === "one-away"
      ? sql`having count(r.id) = ${FOURTH_ORDER_RANK - 1}`
      : opts.filter === "reached"
        ? sql`having max(case when r.rn = ${FOURTH_ORDER_RANK} then r.qualified_at end) >= ${FOURTH_ORDER_PROGRAMME_START.toISOString()}::timestamptz`
        : sql``;

  type Row = {
    id: string;
    email: string;
    full_name: string | null;
    phone: string | null;
    order_count: number;
    net_spent: string | number;
    last_order_at: Date | string | null;
    fourth_order_at: Date | string | null;
    total_count: number;
  };

  const rows = (await exec.execute(sql`
    with ranked as (${rankedCountedOrders(null)}),
    refunds as (
      select order_id, sum(amount_paise) as refunded
      from order_refund_events
      group by order_id
    )
    select c.id, c.email, c.full_name, c.phone,
           count(r.id)::int as order_count,
           (coalesce(sum(r.total), 0) - coalesce(sum(f.refunded), 0))::bigint as net_spent,
           max(r.qualified_at) as last_order_at,
           max(case when r.rn = ${FOURTH_ORDER_RANK} then r.qualified_at end) as fourth_order_at,
           (count(*) over ())::int as total_count
    from customers c
    join ranked r on r.customer_id = c.id
    left join refunds f on f.order_id = r.id
    ${searchClause}
    group by c.id
    ${havingClause}
    order by count(r.id) desc, max(r.qualified_at) desc, c.email
    limit ${pageSize} offset ${offset}
  `)) as unknown as Row[];

  const toDate = (v: Date | string | null) => (v == null ? null : v instanceof Date ? v : new Date(v));

  return {
    items: rows.map((r) => ({
      id: r.id,
      email: r.email,
      fullName: r.full_name,
      phone: r.phone,
      orderCount: r.order_count,
      netSpent: Number(r.net_spent),
      lastOrderAt: toDate(r.last_order_at),
      fourthOrderAt: toDate(r.fourth_order_at),
    })),
    total: rows[0]?.total_count ?? 0,
    page,
    pageSize,
  };
}
