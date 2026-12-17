import type { MySqlConnection } from "../../src/connection/mysql-connection.js";
import type { MySqlPool } from "../../src/connection/pool.js";
import type { Parameters, Session } from "../../src/connection/session.js";

/**
 * A pool whose transactions wait one second at most for a row lock (set on their session, in the
 * test): a lock wait a statement must not have — on a row it does not name, another session holds —
 * fails it at once with ER_LOCK_WAIT_TIMEOUT (1205) instead of passing unseen after the wait. A
 * statement of its own (`run`) runs so too, alone in a transaction of its own.
 */
export function impatient(pool: MySqlPool): MySqlPool {
  const begun =
    (start: MySqlPool["inTransaction"]) =>
    <T>(work: (session: Session) => Promise<T>): Promise<T> =>
      start(async (session) => {
        await session.run("SET SESSION innodb_lock_wait_timeout = 1");
        return work(session);
      });
  return new Proxy(pool, {
    get(target, property) {
      if (property === "inTransaction") return begun((work) => target.inTransaction(work));
      if (property === "inLongTransaction") return begun((work) => target.inLongTransaction(work));
      if (property === "run")
        return (sql: string, parameters?: Parameters) =>
          begun((work) => target.inTransaction(work))((session) => session.run(sql, parameters));
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

/** `connection` whose pool is `impatient`: a store built on it runs its transactions so. */
export function impatientConnection(connection: MySqlConnection): MySqlConnection {
  const pool = impatient(connection.pool);
  return new Proxy(connection, {
    get(target, property) {
      if (property === "pool") return pool;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}
