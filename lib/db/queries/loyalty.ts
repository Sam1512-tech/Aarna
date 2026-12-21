import { eq, sql, type SQL } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import {
  COUNTED_PAYMENT_STATUSES,
  FOURTH_ORDER_PROGRAMME_START,
  FOURTH_ORDER_RANK,
  UNCOUNTED_FULFILLMENT_STATUSES,
  isFourthOrderMilestone,
  type CustomerFilter,
} from "@/lib/loyalty/fourth-order";

const { orders, customers } = schema;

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
 *               A COD order only becomes "paid" on delivery, so "COD counts
 *               once delivered" needs no special case beyond qualified_at.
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

/**
 * Null unless this order is its customer's 4th counted order. Called right
 * after an order starts counting (paid / COD delivered) to decide whether to
 * tell the admins. Because the ranking is derived from the data, not stored,
 * calling it twice for the same order gives the same answer — the "only once"
 * guarantee comes from its callers, which only run on the single committed
 * transition that makes the order count.
 */
export async function getFourthOrderMilestone(
  orderId: string,
  exec: LoyaltyDb = db,
): Promise<FourthOrderMilestone | null> {
  const [order] = await exec
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      customerId: orders.customerId,
      email: orders.email,
      phone: orders.phone,
      total: orders.total,
      paymentMethod: orders.paymentMethod,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  if (!order?.customerId) return null;

  const ranked = (await exec.execute(sql`
    with ranked as (${rankedCountedOrders(sql`o.customer_id = ${order.customerId}`)})
    select id, qualified_at, rn from ranked where id = ${orderId}
  `)) as unknown as RankedRow[];
  const me = ranked[0];
  if (!me || !isFourthOrderMilestone(me.rn, me.qualified_at)) return null;

  const [customer] = await exec
    .select({ fullName: customers.fullName, email: customers.email, phone: customers.phone })
    .from(customers)
    .where(eq(customers.id, order.customerId))
    .limit(1);

  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    customerId: order.customerId,
    customerName: customer?.fullName ?? null,
    email: customer?.email ?? order.email,
    phone: customer?.phone ?? order.phone,
    total: order.total,
    paymentMethod: order.paymentMethod,
  };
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
