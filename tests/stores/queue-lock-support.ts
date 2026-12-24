import mysql from "mysql2/promise";

/**
 * Seams of the lock tests (agbossjs/agboss#1302): a second connection holding rows locked in an open transaction, and
 * a wait on the server's own lock graph (`performance_schema.data_lock_waits`) — no timer decides that a statement
 * waits.
 */

/** A connection holding its transaction open. */
export interface Holder {
  /** The server's id of the holder's connection (`CONNECTION_ID()`, a thread's `PROCESSLIST_ID`). */
  readonly id: number;
  /** Rolls its transaction back and closes the connection. */
  readonly end: () => Promise<void>;
}

/** Opens a transaction on `url` that runs `statement` with `values` and stays open. */
export async function holding(
  url: string,
  statement: string,
  values: readonly unknown[] = [],
): Promise<Holder> {
  const connection = await mysql.createConnection({ uri: url, charset: "UTF8MB4_0900_BIN" });
  await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
  await connection.query("START TRANSACTION");
  await connection.query(statement, [...values]);
  const [rows] = await connection.query("SELECT CONNECTION_ID() AS id");
  const [first] = rows as { id: number }[];
  return { id: first?.id ?? -1, end: () => connection.end() };
}

/**
 * The lock is the connection's by its thread or by its transaction: a row it has just inserted is locked implicitly, and
 * the waiter that turns that lock into an explicit one is reported as the thread that made it. The transaction is known by
 * the table lock its own thread took, never by `information_schema.innodb_trx`: that is a cache the server refreshes only
 * after 0.1 s with no read, so a poll without a pause (or another test's) keeps it as it was before the transaction began.
 */
const BLOCKED_BY = `SELECT 1 FROM performance_schema.data_lock_waits waits
  LEFT JOIN performance_schema.threads blocker ON blocker.THREAD_ID = waits.BLOCKING_THREAD_ID
  WHERE blocker.PROCESSLIST_ID = ? OR EXISTS (SELECT 1 FROM performance_schema.data_locks held
    JOIN performance_schema.threads holder ON holder.THREAD_ID = held.THREAD_ID
    WHERE held.ENGINE_TRANSACTION_ID = waits.BLOCKING_ENGINE_TRANSACTION_ID
      AND held.LOCK_TYPE = 'TABLE' AND holder.PROCESSLIST_ID = ?) LIMIT 1`;

/** The statements of this database that wait for a row's lock, each once, whoever holds it. */
const WAITING = `SELECT COUNT(DISTINCT waits.REQUESTING_ENGINE_TRANSACTION_ID) AS waiting
  FROM performance_schema.data_lock_waits waits
  JOIN performance_schema.data_locks wanted ON wanted.ENGINE_LOCK_ID = waits.REQUESTING_ENGINE_LOCK_ID
  WHERE wanted.OBJECT_SCHEMA = DATABASE()`;

/**
 * Settles once `count` transactions of the test's own database wait for a row, or once `unless` settles first; polls the
 * server, no timer.
 */
export async function waiting(url: string, count: number, unless: Promise<unknown>): Promise<void> {
  const state = { isOver: false };
  const over = (): void => {
    state.isOver = true;
  };
  unless.then(over, over);
  const connection = await mysql.createConnection({ uri: url });
  try {
    while (!state.isOver) {
      const [rows] = await connection.query(WAITING);
      if (Number((rows as { waiting: unknown }[])[0]?.waiting) >= count) return;
    }
  } finally {
    await connection.end();
  }
}

/**
 * Settles `true` once a statement of the server at `url` waits for a lock the connection `id` holds, `false` once
 * `unless` settles first; polls the server, no timer.
 */
export async function blockedBy(
  url: string,
  id: number,
  unless: Promise<unknown>,
): Promise<boolean> {
  const state = { isOver: false };
  const over = (): void => {
    state.isOver = true;
  };
  unless.then(over, over);
  const connection = await mysql.createConnection({ uri: url });
  try {
    while (!state.isOver) {
      const [rows] = await connection.query(BLOCKED_BY, [id, id]);
      if ((rows as unknown[]).length > 0) return true;
    }
    return false;
  } finally {
    await connection.end();
  }
}
