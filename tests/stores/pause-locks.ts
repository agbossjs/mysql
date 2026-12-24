import mysql from "mysql2/promise";
import { rowsOn } from "./pause-fixtures.js";

/** A second session of a test: a transaction held open, and a look at who waits on a lock. */

/** A connection with a transaction begun: the caller ends it with `finish`. */
export interface Holder {
  readonly connection: mysql.Connection;
  /** The server's id of the session (`CONNECTION_ID()`): what a waiter's lock wait names it by. */
  readonly id: number;
}

/** A connection with a transaction begun (`READ COMMITTED`, as the stores run): the caller ends it. */
export async function openTransaction(url: string): Promise<Holder> {
  const connection = await mysql.createConnection({
    uri: url,
    charset: "UTF8MB4_0900_BIN",
    supportBigNumbers: true,
  });
  await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
  await connection.query("START TRANSACTION");
  const [rows] = await connection.query("SELECT CONNECTION_ID() AS id");
  return { connection, id: Number((rows as { id: unknown }[])[0]?.id) };
}

/** The transaction ended (`COMMIT` or `ROLLBACK`) and the connection closed. */
export async function finish(holder: Holder, how: "COMMIT" | "ROLLBACK"): Promise<void> {
  await holder.connection.query(how);
  await holder.connection.end();
}

/**
 * Whether a statement waits for a lock the session `holder` holds — no other test's wait counts. The lock is the
 * holder's by its thread or by its transaction: a row the holder changed is locked implicitly, and the waiter that
 * turns that lock into an explicit one may be reported under another thread than the holder's. The transaction is known by
 * the table lock its own thread took, never by the cached `information_schema.innodb_trx` (`queue-lock-support.ts`).
 */
export async function isWaitingOnLock(url: string, holder: number): Promise<boolean> {
  const rows = await rowsOn(
    url,
    `SELECT COUNT(*) AS waiting FROM performance_schema.data_lock_waits w
     LEFT JOIN performance_schema.threads t ON t.THREAD_ID = w.BLOCKING_THREAD_ID
     WHERE t.PROCESSLIST_ID = ? OR EXISTS (SELECT 1 FROM performance_schema.data_locks held
       JOIN performance_schema.threads holder ON holder.THREAD_ID = held.THREAD_ID
       WHERE held.ENGINE_TRANSACTION_ID = w.BLOCKING_ENGINE_TRANSACTION_ID
         AND held.LOCK_TYPE = 'TABLE' AND holder.PROCESSLIST_ID = ?)`,
    [holder, holder],
  );
  return Number(rows[0]?.waiting) > 0;
}

/**
 * Whether `work` waited for a lock before it finished: the probe asks the server until the work
 * ends or a statement waits — a blocked statement is seen as blocked, never timed out.
 */
export async function blockedBefore(
  url: string,
  holder: number,
  work: Promise<unknown>,
): Promise<boolean> {
  const state = { isFinished: false };
  const finished = work.then(
    () => false,
    () => false,
  );
  void finished.then(() => {
    state.isFinished = true;
  });
  const probe = (async (): Promise<boolean> => {
    while (!state.isFinished) if (await isWaitingOnLock(url, holder)) return true;
    return false;
  })();
  return Promise.race([probe, finished]);
}
