import { createFakeDb, type FakeQuery } from "./fake-db";

/**
 * A small in-memory shop for the return/exchange/refund tests, on top of
 * createFakeDb: one order, its items, stock and returns. Unlike a fixed list of
 * answers it remembers what was written, honours the WHERE a write is guarded
 * by, and undoes a transaction that throws, so a test can click twice, fail half
 * way and try again.
 */

export interface ShopReturn {
  id: string;
  orderItemId: string;
  status: string;
  type: "return" | "exchange";
  qcOutcome: "pass" | "fail" | null;
  refundAmount: number | null;
  desiredVariantId: string | null;
  outboundAwb: string | null;
  razorpayRefundId: string | null;
  delhiveryReversePickupId: string | null;
  adminNote: string | null;
  [column: string]: unknown;
}

export interface ShopState {
  order: Record<string, unknown> & { id: string; discount: number; paymentStatus: string };
  items: {
    id: string;
    variantId: string;
    productId: string;
    quantity: number;
    unitPriceSnapshot: number;
    lineTotal: number;
  }[];
  returns: ShopReturn[];
  /** Pieces in stock per variant. */
  stock: Record<string, number>;
  movements: { variantId: string; delta: number; reason: string; referenceId: string }[];
  refunds: { razorpayRefundId: string | null; amountPaise: number }[];
  creditNotes: Record<string, unknown>[];
}

export const ADDRESS = {
  fullName: "Priya Sharma",
  line1: "12 MG Road",
  pincode: "560001",
  city: "Bengaluru",
  state: "Karnataka",
  phone: "9999999999",
};

export function item(id: string, price: number, quantity = 1) {
  return {
    id,
    variantId: `variant-of-${id}`,
    productId: "product-1",
    quantity,
    unitPriceSnapshot: price,
    lineTotal: price * quantity,
  };
}

export function returnOf(orderItemId: string, over: Partial<ShopReturn> = {}): ShopReturn {
  return {
    id: `ret-${orderItemId}`,
    orderItemId,
    status: "received",
    type: "return",
    qcOutcome: null,
    refundAmount: null,
    desiredVariantId: null,
    outboundAwb: null,
    razorpayRefundId: null,
    delhiveryReversePickupId: null,
    adminNote: null,
    ...over,
  };
}

export function createReturnsShop(start: Partial<ShopState> = {}) {
  const shop = {
    state: {
      order: {
        id: "order-1",
        orderNumber: "AARNA-000123",
        customerId: "cust-1",
        email: "priya@example.com",
        phone: "9999999999",
        whatsappOptIn: true,
        shippingAddress: ADDRESS,
        paymentMethod: "prepaid",
        paymentStatus: "paid",
        fulfillmentStatus: "delivered",
        deliveredAt: new Date(),
        razorpayPaymentId: "pay_1",
        discount: 0,
        total: 300000,
      },
      items: [],
      returns: [],
      stock: {},
      movements: [],
      refunds: [],
      creditNotes: [],
      ...start,
    } as ShopState,
    /** Set to make a query fail: return an error for the ones that should. */
    failOn: (_query: FakeQuery): Error | null => null,
  };

  let wroteInTransaction = false;

  function answer(q: FakeQuery): unknown {
    const failure = shop.failOn(q);
    if (failure) throw failure;
    const { state } = shop;
    if (q.tx !== null && (q.op === "insert" || (q.op === "update" && q.table !== "returns"))) {
      wroteInTransaction = true;
    }

    switch (`${q.op} ${q.table}`) {
      case "select returns":
        return state.returns.filter((r) => matches(q.where, "returns", r) && inOrder(q, r)).map(joined);
      case "update returns": {
        const hit = state.returns.filter((r) => matches(q.where, "returns", r));
        const refundId = q.set?.razorpayRefundId;
        if (refundId && hit.length > 0 && state.returns.some((r) => r.razorpayRefundId === refundId && !hit.includes(r))) {
          throw Object.assign(new Error("duplicate key"), { cause: { code: "23505" } });
        }
        hit.forEach((r) => Object.assign(r, q.set));
        if (q.tx !== null && hit.length > 0) wroteInTransaction = true;
        return hit.map((r) => ({ ...r }));
      }
      case "insert returns": {
        const row = returnOf("", { status: "requested", ...(q.values as object) });
        row.id = `ret-${row.orderItemId}`;
        state.returns.push(row);
        return [{ ...row }];
      }
      case "select order_items": {
        const total = state.items.reduce((sum, i) => sum + i.lineTotal, 0);
        return state.items
          .filter((i) => matches(q.where, "order_items", { ...i, orderId: state.order.id }))
          .map((i) => ({ ...state.order, ...i, orderItemId: i.id, orderId: state.order.id, unitPrice: i.unitPriceSnapshot, total }));
      }
      case "select orders":
        return matches(q.where, "orders", state.order) ? [{ ...state.order }] : [];
      case "update orders":
        Object.assign(state.order, q.set);
        return [{ ...state.order }];
      case "select order_refund_events":
        return [{ total: state.refunds.reduce((sum, r) => sum + r.amountPaise, 0) }];
      case "insert order_refund_events": {
        const row = q.values as ShopState["refunds"][number];
        if (row.razorpayRefundId && state.refunds.some((r) => r.razorpayRefundId === row.razorpayRefundId)) {
          return [];
        }
        state.refunds.push({ ...row });
        return [{ id: "event" }];
      }
      case "select product_variants":
        return Object.entries(state.stock)
          .filter(([id]) => q.where.includes(`'${id}'`))
          .map(([, stock]) => ({ stock, weightGrams: null, productId: "product-1" }));
      case "update product_variants": {
        const id = Object.keys(state.stock).find((v) => q.where.includes(`'${v}'`));
        if (id) state.stock[id] = q.set?.stock as number;
        return [];
      }
      case "select inventory_movements":
        return state.movements.filter((m) => q.where.includes(`'${m.referenceId}'`));
      case "insert inventory_movements":
        state.movements.push({ ...(q.values as ShopState["movements"][number]) });
        return [];
      case "select credit_notes":
        return state.creditNotes.filter((c) => q.where.includes(`'${c.razorpayRefundId}'`));
      case "insert credit_notes": {
        // The number is SQL (nextval), which only Postgres can work out.
        const { creditNoteNumber: _number, ...row } = q.values as Record<string, unknown>;
        state.creditNotes.push(row);
        return [];
      }
      case "execute null":
        // Set-up checks: the table and the number sequence are already there.
        return [{ existed: true, exists: true }];
      default:
        return [];
    }
  }

  /** A return with the item and order columns the real queries join on. */
  function joined(r: ShopReturn) {
    const { order, items } = shop.state;
    const { id: _id, ...line } = items.find((i) => i.id === r.orderItemId)!;
    return {
      ...order,
      ...line,
      ...r,
      returnId: r.id,
      orderId: order.id,
      reversePickupAwb: r.delhiveryReversePickupId,
    };
  }

  function inOrder(q: FakeQuery, r: ShopReturn) {
    return !q.where.includes('"order_items"."order_id"') || shop.state.items.some((i) => i.id === r.orderItemId);
  }

  const fake = createFakeDb(answer);
  // One transaction at a time, which is what locking the return's row does to
  // two that touch the same return. One that throws is undone.
  const run = fake.db.transaction;
  let previous: Promise<unknown> = Promise.resolve();
  fake.db.transaction = (body) => {
    const mine = previous.then(async () => {
      const before = structuredClone(shop.state);
      wroteInTransaction = false;
      try {
        return await run(body);
      } catch (err) {
        if (wroteInTransaction) shop.state = before;
        throw err;
      }
    });
    previous = mine.catch(() => undefined);
    return mine;
  };

  return Object.assign(shop, fake);
}

/** Checks a row against the simple conditions in a WHERE (all joined by AND). */
function matches(where: string, table: string, row: Record<string, unknown>): boolean {
  const conditions = where.matchAll(
    new RegExp(`"${table}"\\."(\\w+)" (?:(=|<>) '([^']*)'|is (not )?null|in \\(([^)]*)\\))`, "g"),
  );
  for (const [, column, operator, value, not, list] of conditions) {
    const actual = row[column.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())] ?? null;
    const ok = operator
      ? (actual === value) === (operator === "=")
      : list !== undefined
        ? list.includes(`'${actual}'`)
        : (actual === null) !== Boolean(not);
    if (!ok) return false;
  }
  return true;
}
