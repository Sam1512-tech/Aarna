/**
 * A stand-in for `db` in action tests. It keeps the real schema and the real
 * drizzle conditions, answers each query from a queue, and writes down what the
 * code asked for, so a test can check which rows a write was limited to.
 *
 *   vi.mock("@/lib/db", async () => (await import("@/lib/test/fake-db")).fakeDbModule());
 *   fakeDb.reply("select products", [{ ...row }]);
 *
 * Queries on the same table are answered in the order they were queued. One
 * with nothing queued returns no rows.
 */
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as schema from "@/lib/db/schema";

type Op = "select" | "insert" | "update" | "delete";

export interface RecordedQuery {
  op: Op;
  table: string;
  /** What update().set() or insert().values() was given. */
  data?: unknown;
  /** The WHERE clause as text, e.g. `"products"."id" = $1`. */
  where: string;
  params: unknown[];
  orderBy: string[];
  /** True when the row was locked with FOR UPDATE. */
  locked: boolean;
  inTransaction: boolean;
}

const dialect = new PgDialect();
const render = (part: SQL) => dialect.sqlToQuery(part);

function createFakeDb() {
  const replies = new Map<string, unknown[]>();
  const queries: RecordedQuery[] = [];

  function build(op: Op, table: Table | null, inTransaction: boolean) {
    const query: RecordedQuery = {
      op,
      table: table ? getTableName(table) : "",
      where: "",
      params: [],
      orderBy: [],
      locked: false,
      inTransaction,
    };
    let answered: Promise<unknown> | null = null;
    const run = () => {
      answered ??= (async () => {
        queries.push(query);
        const reply = replies.get(`${op} ${query.table}`)?.shift() ?? [];
        if (reply instanceof Error) throw reply;
        return reply;
      })();
      return answered;
    };
    const chain: Record<string, unknown> = {
      from: (t: Table) => ((query.table = getTableName(t)), chain),
      where: (c?: SQL) => {
        if (c) ({ sql: query.where, params: query.params } = render(c));
        return chain;
      },
      orderBy: (...parts: SQL[]) => {
        query.orderBy = parts.map((p) => render(p).sql);
        return chain;
      },
      for: () => ((query.locked = true), chain),
      set: (data: unknown) => ((query.data = data), chain),
      values: (data: unknown) => ((query.data = data), chain),
      then: (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => run().then(ok, fail),
      catch: (fail: (e: unknown) => unknown) => run().catch(fail),
    };
    for (const m of ["innerJoin", "leftJoin", "limit", "offset", "groupBy", "returning", "onConflictDoNothing", "onConflictDoUpdate"]) {
      chain[m] = () => chain;
    }
    return chain;
  }

  const handle = (inTransaction: boolean) => ({
    select: () => build("select", null, inTransaction),
    selectDistinct: () => build("select", null, inTransaction),
    insert: (t: Table) => build("insert", t, inTransaction),
    update: (t: Table) => build("update", t, inTransaction),
    delete: (t: Table) => build("delete", t, inTransaction),
  });

  return {
    db: {
      ...handle(false),
      transaction: async <T>(run: (tx: unknown) => Promise<T>) => run(handle(true)),
    },
    queries,
    /** Queue the rows (or the error) for the next query of this kind, e.g. "select products". */
    reply(kind: `${Op} ${string}`, rowsOrError: unknown[] | Error) {
      replies.set(kind, [...(replies.get(kind) ?? []), rowsOrError]);
    },
    /** Everything recorded for one kind of query, in order. */
    ran(kind: `${Op} ${string}`) {
      return queries.filter((q) => `${q.op} ${q.table}` === kind);
    },
    reset() {
      replies.clear();
      queries.length = 0;
    },
  };
}

export const fakeDb = createFakeDb();
export const fakeDbModule = () => ({ db: fakeDb.db, schema });
