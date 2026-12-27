/**
 * Who the 4th-order email is about, and that each customer is announced once.
 *
 * Runs the REAL claimFourthOrderAlert with the database faked: `counted` is what
 * the ranking query would return, and the message log remembers what was written.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeQuery } from "@/lib/test-utils/fake-db";

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/lib/test-utils/fake-db").createFakeDb>,
  /** The customer's counted orders in ranking order: id and when it started to count. */
  counted: [] as [id: string, at: string][],
  log: [] as { id: number; status: string; [column: string]: unknown }[],
}));

vi.mock("@/lib/db", async () => ({
  get db() {
    return h.fake.db;
  },
  schema: await import("@/lib/db/schema"),
}));

import { createFakeDb } from "@/lib/test-utils/fake-db";
import { claimFourthOrderAlert, finishFourthOrderAlert } from "./loyalty";

const OWNER = "owner@example.com";

function answer(q: FakeQuery): unknown {
  switch (`${q.op} ${q.table}`) {
    case "select orders": {
      const id = /"orders"\."id" = '([^']*)'/.exec(q.where)![1];
      return [{ customerId: "c1", orderNumber: `AARNA-${id}`, email: "order@example.com", phone: null, total: 100000, paymentMethod: "cod" }];
    }
    case "execute null":
      if (!q.where.includes("ranked")) return [];
      // Paid isn't enough for Cash on Delivery: a customer can pay before it arrives.
      expect(q.where).toContain("(o.payment_method <> 'cod' or o.fulfillment_status = 'delivered')");
      return h.counted.flatMap(([id, at], i) => (i === 3 ? [{ id, qualified_at: at, rn: 4 }] : []));
    case "select message_log":
      expect(q.where).toContain(`"message_log"."template_key" = 'fourth_order_alert'`);
      expect(q.where).toContain(`"orders"."customer_id" = 'c1'`);
      expect(q.where).toContain(
        `("message_log"."status" = 'sent' or ("message_log"."status" = 'queued' and "message_log"."created_at" > now() - interval '10 minutes'))`,
      );
      return h.log.filter((m) => m.status === "sent" || (m.status === "queued" && !m.old));
    case "select customers":
      return [{ fullName: "Asha Rao", email: "asha@example.com", phone: "98" }];
    case "insert message_log":
      h.log.push({ id: h.log.length + 1, status: "queued", ...(q.values as object) });
      return [{ id: h.log.length }];
    case "update message_log":
      Object.assign(h.log.find((m) => q.where.includes(`= ${m.id}`))!, q.set);
      return [];
  }
}

const OLD: [string, string][] = [
  ["a", "2026-12-21T10:00:00Z"],
  ["b", "2026-12-22T10:00:00Z"],
];
/** The orders announced when these are counted, one after the other, by the number in the email. */
async function announced(...orderIds: string[]) {
  const found = [];
  for (const id of orderIds) {
    const alert = await claimFourthOrderAlert(id, OWNER);
    found.push(alert?.orderNumber.replace("AARNA-", "") ?? null);
  }
  return found;
}

beforeEach(() => {
  h.fake = createFakeDb(answer);
  h.log = [];
});

describe("claimFourthOrderAlert", () => {
  it("announces a 4th order with what the owner needs, and records it", async () => {
    h.counted = [...OLD, ["c", "2026-12-23T10:00:00Z"], ["d", "2026-12-25T10:00:00Z"]];
    expect(await claimFourthOrderAlert("d", OWNER)).toEqual({
      logId: 1,
      orderId: "d",
      orderNumber: "AARNA-d",
      customerId: "c1",
      customerName: "Asha Rao",
      email: "asha@example.com",
      phone: "98",
      total: 100000,
      paymentMethod: "cod",
    });
    expect(h.log).toEqual([
      { id: 1, status: "queued", channel: "email", toAddress: OWNER, templateKey: "fourth_order_alert", orderId: "d" },
    ]);
  });

  it("announces nothing before the 4th", async () => {
    h.counted = [...OLD, ["c", "2026-12-23T10:00:00Z"]];
    expect(await announced("c")).toEqual([null]);
    expect(h.log).toEqual([]);
  });

  it("announces nothing for a 4th order from before the programme started, whatever is ordered next", async () => {
    h.counted = [["a", "2026-10-01"], ["b", "2026-10-02"], ["c", "2026-10-03"], ["d", "2026-12-10"], ["e", "2026-12-25"]];
    expect(await announced("e")).toEqual([null]);
  });

  // The 5-minute check counts all it found first, and only then sends its emails.
  it("announces once when one check counts a customer's 3rd and 4th together", async () => {
    h.counted = [...OLD, ["c", "2026-12-25T10:00:00Z"], ["d", "2026-12-25T10:00:01Z"]];
    expect(await announced("c", "d")).toEqual(["d", null]);
  });

  it("announces once when one check counts a late 4th and a new 5th together", async () => {
    h.counted = [...OLD, ["c", "2026-12-23T10:00:00Z"], ["late", "2026-12-24T10:00:00Z"], ["e", "2026-12-25T10:00:00Z"]];
    expect(await announced("e", "late")).toEqual(["late", null]);
  });

  it("announces the order that became the 4th when an earlier one is counted late", async () => {
    h.counted = [...OLD, ["late", "2026-12-23T10:00:00Z"], ["d", "2026-12-24T10:00:00Z"]];
    expect(await announced("late")).toEqual(["d"]);
  });

  it("stays quiet when a late one pushes another order into 4th place after the email", async () => {
    h.counted = [...OLD, ["c", "2026-12-23T10:00:00Z"], ["d", "2026-12-24T10:00:00Z"]];
    expect(await announced("d")).toEqual(["d"]);
    h.counted.splice(2, 0, ["late", "2026-12-22T12:00:00Z"]);
    expect(await announced("late")).toEqual([null]);
  });

  it("tries again at the customer's next order when the email couldn't be sent", async () => {
    h.counted = [...OLD, ["c", "2026-12-23T10:00:00Z"], ["d", "2026-12-24T10:00:00Z"]];
    await announced("d");
    await finishFourthOrderAlert(1, false);
    h.counted.push(["e", "2026-12-25T10:00:00Z"]);
    expect(await announced("e")).toEqual(["d"]);

    await finishFourthOrderAlert(2, true);
    expect(h.log.map((m) => m.status)).toEqual(["failed", "sent"]);
    expect(await announced("e")).toEqual([null]);
  });

  it("tries again at the customer's next order when it was cut off before the email", async () => {
    h.counted = [...OLD, ["c", "2026-12-23T10:00:00Z"], ["d", "2026-12-24T10:00:00Z"]];
    await announced("d");
    h.log[0].old = true;
    h.counted.push(["e", "2026-12-25T10:00:00Z"]);
    expect(await announced("e")).toEqual(["d"]);
  });

  it("looks and records in one transaction, one at a time per customer", async () => {
    h.counted = [...OLD, ["c", "2026-12-23T10:00:00Z"], ["d", "2026-12-24T10:00:00Z"]];
    await announced("d");
    const { queries } = h.fake;
    expect(queries.every((q) => q.tx === 0)).toBe(true);
    const lock = queries.findIndex((q) => q.where.includes("pg_advisory_xact_lock(hashtext('fourth-order:c1'))"));
    const reads = queries.findIndex((q) => q.where.includes("ranked"));
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(reads);
  });
});
