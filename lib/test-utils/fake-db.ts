import { getTableName, sql, type SQL } from "drizzle-orm";
import { PgDialect, type PgColumn, type PgTable } from "drizzle-orm/pg-core";

/**
 * A stand-in for `db` in unit tests: takes the same chained calls Drizzle does
 * and, when a query is awaited, hands it to `answer` as plain data. It checks
 * what the code asked for; whether Postgres accepts the SQL is a separate matter.
 */
export interface FakeQuery {
  op: "select" | "insert" | "update" | "delete" | "execute";
  table: string | null;
  values?: unknown;
  set?: Record<string, unknown>;
  /** The WHERE as SQL text with its values filled in, e.g. `"orders"."id" = 'o1'`. */
  where: string;
  /** The ORDER BY, in order, e.g. `"orders"."id" asc`. */
  orderBy: string[];
  forUpdate: boolean;
  /** Which transaction it ran in (null = none). */
  tx: number | null;
}

const dialect = new PgDialect();

export function sqlText(condition: SQL | undefined): string {
  if (!condition) return "";
  const { sql: text, params } = dialect.sqlToQuery(condition);
  return text.replace(/\$(\d+)/g, (_, n) => {
    const value = params[Number(n) - 1];
    return typeof value === "string" ? `'${value}'` : String(value);
  });
}

export function createFakeDb(answer: (query: FakeQuery) => unknown) {
  const queries: FakeQuery[] = [];
  const transactions: Array<"committed" | "rolled back"> = [];

  function build(op: FakeQuery["op"], tx: number | null, table: PgTable | null = null) {
    const query: FakeQuery = {
      op,
      table: table ? getTableName(table) : null,
      where: "",
      orderBy: [],
      forUpdate: false,
      tx,
    };
    let run: Promise<unknown> | null = null;
    const start = () =>
      (run ??= (async () => {
        queries.push(query);
        return (await answer(query)) ?? [];
      })());
    const chain: Record<string, unknown> = {
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => start().then(ok, bad),
      catch: (bad: (e: unknown) => unknown) => start().catch(bad),
      finally: (done: () => void) => start().finally(done),
      from: (t: PgTable) => ((query.table = getTableName(t)), chain),
      values: (v: unknown) => ((query.values = v), chain),
      set: (v: Record<string, unknown>) => ((query.set = v), chain),
      where: (c: SQL | undefined) => ((query.where = sqlText(c)), chain),
      orderBy: (...by: Array<SQL | PgColumn>) => {
        query.orderBy = by.map((part) => sqlText(sql`${part}`));
        return chain;
      },
      for: () => ((query.forUpdate = true), chain),
    };
    for (const step of [
      "innerJoin", "leftJoin", "limit", "offset", "groupBy", "returning",
      "onConflictDoNothing", "onConflictDoUpdate",
    ]) {
      chain[step] = () => chain;
    }
    return chain;
  }

  function handle(tx: number | null) {
    return {
      select: () => build("select", tx),
      insert: (t: PgTable) => build("insert", tx, t),
      update: (t: PgTable) => build("update", tx, t),
      delete: (t: PgTable) => build("delete", tx, t),
      execute: (statement: SQL) => {
        const chain = build("execute", tx);
        (chain.where as (c: SQL) => unknown)(statement);
        return chain;
      },
      transaction: async (body: (t: unknown) => Promise<unknown>) => {
        const id = transactions.length;
        transactions.push("rolled back");
        const result = await body(handle(id));
        transactions[id] = "committed";
        return result;
      },
    };
  }

  return { db: handle(null), queries, transactions };
}
