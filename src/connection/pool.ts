import mysql, { type Pool, type PoolConnection, type PoolOptions } from "mysql2/promise";
import { MySqlConnectionClosedError } from "../errors.js";
import { connectTimeoutOf, typeCast } from "./pool-options.js";
import type { Queryable } from "./query.js";
import { assertSupportedVersion, sessionStatementsOf } from "./server-session.js";
import { prefixedOf, Session, type Answer, type Parameters } from "./session.js";
import { LONG_COMMAND_TIMEOUT } from "./settings.js";
import { MySqlActors } from "../stores/actors/mysql-actors.js";
import { z } from "zod";

/** What the pool of one connection is made of (settings, checked). */
export interface PoolSettings {
  readonly url: string;
  readonly tablePrefix: string;
  readonly poolSize: number;
  readonly commandTimeout: number;
  /** The idle bound of a session, ms (the server's `wait_timeout`). */
  readonly idleTimeout: number;
}

const VersionRow = z.object({ version: z.string() });

/** A mysql2 pool of `size` connections to `url`, as every connection of the package is opened. */
function poolOf(url: string, size: number): Pool {
  const options: PoolOptions = {
    uri: url,
    connectionLimit: size,
    connectTimeout: connectTimeoutOf(url),
    charset: "UTF8MB4_0900_BIN",
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: true,
    multipleStatements: false,
    enableKeepAlive: true,
    typeCast,
  };
  const pool = mysql.createPool(options);
  // an idle connection that fails (the server's idle bound ended it) leaves the pool by itself;
  // nothing to do but not crash
  pool.on("connection", (connection) => {
    connection.on("error", () => undefined);
  });
  return pool;
}

/**
 * The pool of one application instance: `poolSize` connections, each set up once before it is
 * first lent (`server-session.ts`) — and the first one checks the server is a MySQL this package
 * runs on (`MySqlUnsupportedVersionError` otherwise). A statement outside a transaction takes a
 * connection for itself; a transaction keeps one for all its statements, so a pool of one never
 * deadlocks. A connection that failed past trust is destroyed, never given back.
 *
 * Beside it, a pool of one connection of the same setup (`seeder`, agbossjs/mysql#4): the autocommit
 * insert that seeds a tenant's lock row while the caller's transaction holds a connection of the main
 * pool. A pool of one would otherwise wait for itself on the first actor-bearing write of a tenant.
 * An instance opens at most `poolSize` + 1 connections.
 */
export class MySqlPool implements Queryable {
  /** The actor machinery of the pool (agbossjs/agboss#1471): the key ring every store's write guard works under. */
  readonly actors: MySqlActors;
  /** One autocommit statement on the side connection: a lock row's seed, never inside a transaction. */
  readonly seeder: Queryable;
  readonly #pool: Pool;
  readonly #side: Pool;
  readonly #settings: PoolSettings;
  readonly #prefixed: (sql: string) => string;
  readonly #ready = new WeakSet<PoolConnection>();
  #isClosed = false;

  constructor(settings: PoolSettings) {
    this.#settings = settings;
    this.#prefixed = prefixedOf(settings.tablePrefix);
    this.#pool = poolOf(settings.url, settings.poolSize);
    this.#side = poolOf(settings.url, 1);
    this.seeder = {
      run: (sql, parameters) => this.#withSession(this.#side, (s) => s.run(sql, parameters)),
    };
    this.actors = new MySqlActors(this.seeder);
  }

  /** The configured table prefix (`""` for none). */
  get tablePrefix(): string {
    return this.#settings.tablePrefix;
  }

  /** A statement's table names under the prefix: for a statement run outside the package's helpers. */
  prefixed(sql: string): string {
    return this.#prefixed(sql);
  }

  /** One statement on a connection of its own. */
  async run(sql: string, parameters: Parameters = []): Promise<Answer> {
    return this.withSession((session) => session.run(sql, parameters));
  }

  /** `work` with one connection of the pool, not in a transaction. */
  withSession<TResult>(work: (session: Session) => Promise<TResult>): Promise<TResult> {
    return this.#withSession(this.#pool, work);
  }

  /**
   * `work` in one transaction on one connection: `START TRANSACTION` (the session is `READ
   * COMMITTED`) → the work → `COMMIT`, rolled back when the work throws. A connection lost or stuck
   * is not rolled back on (the server rolls the transaction back when the session ends) and not
   * given back; the work's own error is what rejects.
   */
  inTransaction<TResult>(work: (session: Session) => Promise<TResult>): Promise<TResult> {
    return this.withSession(async (session) => {
      await session.run("START TRANSACTION");
      try {
        const result = await work(session);
        await session.run("COMMIT");
        return result;
      } catch (error) {
        if (!session.isBroken) await session.run("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  /** `work` in one transaction whose statements may run for `LONG_COMMAND_TIMEOUT` (a retention's delete). */
  inLongTransaction<TResult>(work: (session: Session) => Promise<TResult>): Promise<TResult> {
    return this.inTransaction(async (session) => {
      session.useLongTimeout(LONG_COMMAND_TIMEOUT);
      return work(session);
    });
  }

  /** Ends the pool: idle connections close, the ones in use are destroyed. */
  async end(): Promise<void> {
    if (this.#isClosed) return;
    this.#isClosed = true;
    await Promise.all(
      [this.#pool.end(), this.#side.end()].map((ended) => ended.catch(() => undefined)),
    );
  }

  async #withSession<TResult>(
    pool: Pool,
    work: (session: Session) => Promise<TResult>,
  ): Promise<TResult> {
    const session = await this.#checkout(pool);
    try {
      return await work(session);
    } finally {
      this.#giveBack(session);
    }
  }

  async #checkout(pool: Pool): Promise<Session> {
    if (this.#isClosed) throw new MySqlConnectionClosedError();
    const connection = await pool.getConnection();
    const session = new Session(connection, {
      prefixed: this.#prefixed,
      commandTimeout: this.#settings.commandTimeout,
      actors: this.actors,
    });
    if (this.#ready.has(connection)) return session;
    try {
      const [rows] = await connection.query("SELECT VERSION() AS version");
      assertSupportedVersion(VersionRow.parse((rows as unknown[])[0]).version);
      const { commandTimeout, idleTimeout } = this.#settings;
      for (const statement of sessionStatementsOf(commandTimeout, idleTimeout))
        await connection.query(statement);
    } catch (error) {
      connection.destroy();
      throw error;
    }
    this.#ready.add(connection);
    return session;
  }

  #giveBack(session: Session): void {
    if (session.isBroken) return;
    session.connection.release();
  }
}
