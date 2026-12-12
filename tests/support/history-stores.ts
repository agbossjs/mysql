import { afterAll } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { onDatabase } from "./database.js";

/**
 * The helpers of the history, tree and audit-log store tests: a connection on a test database that
 * closes after the file, the raw rows of a `SELECT`, and the lock waits a second connection sees.
 */

/** A connection (a pool of its own) to `url`, ended after the file's tests. */
export function connectionTo(url: string, tablePrefix = ""): MySqlConnection {
  const connection = new MySqlConnection({ url, tablePrefix, poolSize: 4 });
  afterAll(() => connection.onDestroy());
  return connection;
}

/** The rows of a `SELECT` run on its own connection. */
export async function rawRows(url: string, sql: string): Promise<Record<string, unknown>[]> {
  const [rows] = await onDatabase(url, [sql]);
  return rows as Record<string, unknown>[];
}

/** Statements run on their own connection (a fixture a store would not write). */
export async function raw(url: string, ...statements: string[]): Promise<void> {
  await onDatabase(url, statements);
}

/** How many lock waits the server shows now on the tables of the database at `url` (a transaction blocked on another's row). */
export async function lockWaits(url: string): Promise<number> {
  const schema = new URL(url).pathname.slice(1);
  const [row] = await rawRows(
    url,
    `SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w
     JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
     WHERE l.OBJECT_SCHEMA = '${schema}'`,
  );
  return Number(row?.n);
}

/** Resolves once a lock wait is on the server; rejects after `attempts` looks (no timer: each look is a query). */
export async function lockWaitSeen(url: string, attempts = 2000): Promise<void> {
  for (let look = 0; look < attempts; look += 1) if ((await lockWaits(url)) > 0) return;
  throw new Error("no statement waited for a lock");
}
