import type { PoolConnection } from "mysql2/promise";
import { MySqlParameterError } from "../errors.js";
import type { MySqlActors } from "../stores/actors/mysql-actors.js";
import { isCommit, isEndedBefore, isLostConnection, outcomeOf } from "./outcome.js";

/**
 * One connection of the pool as the stores use it: every statement written with the package's
 * table names (`agboss_…`) runs on the configured prefix's tables, its parameters checked to be
 * plain values (never an object the driver's escaping would expand into SQL), under the command
 * timeout, its failure read as the core's store error it is (`outcome.ts`). After a statement of
 * unknown outcome or a client-side timeout the connection is past trust: it is destroyed, never
 * given back to the pool, and every later statement on it rejects with that outcome.
 */

/** A statement's parameters, `?` first to last. */
export type Parameters = readonly unknown[];

/** What a statement answered: its rows, or the count of rows it changed. */
export interface Answer {
  readonly rows: readonly unknown[];
  readonly affectedRows: number;
  readonly insertId: number;
}

/** How much later than the server's bounds the client gives up on an answer. */
export const CLIENT_TIMEOUT_MARGIN = 1000;

/** `agboss_` at the start of a name: every table, index and constraint of the schema. */
const TABLE_NAME = /\bagboss_/gu;

/**
 * The most statement texts a prefix's cache keeps (agbossjs/mysql#4): the stores' own statements are
 * a few hundred fixed texts; a text past the bound (an application's statement with inlined values)
 * is rewritten each time, never kept, so the cache never grows without limit.
 */
export const MAX_CACHED_STATEMENTS = 1000;

/**
 * The statement with every `agboss_` name under `prefix`: as it is for no prefix (nothing cached),
 * else rewritten, the first `MAX_CACHED_STATEMENTS` texts cached in `cache`.
 */
export function prefixedOf(
  prefix: string,
  cache = new Map<string, string>(),
): (sql: string) => string {
  if (prefix === "") return (sql) => sql;
  return (sql) => {
    const found = cache.get(sql) ?? sql.replace(TABLE_NAME, `${prefix}agboss_`);
    if (cache.size < MAX_CACHED_STATEMENTS) cache.set(sql, found);
    return found;
  };
}

/** The kind of a value a statement never binds; `undefined` for one it binds. */
function refusedKindOf(value: unknown): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : String(value);
  if (typeof value === "bigint" || Buffer.isBuffer(value)) return undefined;
  return Array.isArray(value) ? "an array" : typeof value;
}

/** `parameters` as the driver takes them; `MySqlParameterError` for one that is no plain value. */
export function checkedParameters(parameters: Parameters): unknown[] {
  parameters.forEach((value, index) => {
    const kind = refusedKindOf(value);
    if (kind !== undefined) throw new MySqlParameterError(index + 1, kind);
  });
  return [...parameters];
}

export const isBegin = (sql: string): boolean => /^\s*(?:begin|start\s+transaction)\b/iu.test(sql);
export const isEnd = (sql: string): boolean => /^\s*(?:commit|rollback)\b/iu.test(sql);

/** The answer of a statement, rows or a write's counts, as `Answer`. */
function answerOf(result: unknown): Answer {
  if (Array.isArray(result)) return { rows: result as unknown[], affectedRows: 0, insertId: 0 };
  const header = result as { readonly affectedRows?: number; readonly insertId?: number };
  return { rows: [], affectedRows: header.affectedRows ?? 0, insertId: header.insertId ?? 0 };
}

/** What a session is made of: its connection, the prefix rewrite and its timeouts. */
export interface SessionOptions {
  readonly prefixed: (sql: string) => string;
  readonly commandTimeout: number;
  /** The pool's actor machinery (agbossjs/agboss#1471): what the write guard of a write in this session reads. */
  readonly actors?: MySqlActors;
}

export class Session {
  #isInTransaction = false;
  #longTimeout: number | undefined;
  #poisonedBy: Error | undefined;
  #isBroken = false;
  #hasAnswered = false;
  #wasEndedBefore = false;

  constructor(
    readonly connection: PoolConnection,
    private readonly options: SessionOptions,
  ) {}

  /** The actor machinery of the pool that lent the session (the write guard finds it here). */
  get actors(): MySqlActors | undefined {
    return this.options.actors;
  }

  /** Whether the connection must not go back to the pool (lost, stuck, or of unknown state). */
  get isBroken(): boolean {
    return this.#isBroken;
  }

  /**
   * Whether the session's first statement met the server's notice that it had ended the session for
   * inactivity (agbossjs/mysql#4): nothing of the session ever ran, so its work may run again on
   * another connection.
   */
  get wasEndedBefore(): boolean {
    return this.#wasEndedBefore;
  }

  /** The statements of the transaction run under `timeout` ms until it ends (a retention's delete). */
  useLongTimeout(timeout: number): void {
    this.#longTimeout = timeout;
  }

  /** Runs `sql` (its `agboss_` names under the prefix) with `parameters`; rejects as `outcome.ts` reads it. */
  run(sql: string, parameters: Parameters = []): Promise<Answer> {
    return this.#run(sql, this.options.prefixed(sql), parameters);
  }

  /** Runs `sql` as it is written (an application's own statement in the effect's transaction). */
  runVerbatim(sql: string, parameters: Parameters = []): Promise<Answer> {
    return this.#run(sql, sql, parameters);
  }

  async #run(sql: string, sent: string, parameters: Parameters): Promise<Answer> {
    if (this.#poisonedBy !== undefined) throw this.#poisonedBy;
    const values = checkedParameters(parameters);
    const isInTransaction = this.#isInTransaction;
    const timeout = this.#longTimeout ?? this.options.commandTimeout;
    try {
      const [result] = await this.connection.query({
        sql: sent,
        values,
        timeout: timeout + CLIENT_TIMEOUT_MARGIN,
      });
      this.#track(sql);
      this.#hasAnswered = true;
      return answerOf(result);
    } catch (error) {
      this.#wasEndedBefore = !this.#hasAnswered && isEndedBefore(error);
      if (isEnd(sql)) this.#endTransaction();
      const outcome = outcomeOf(error, {
        sql,
        isInTransaction: isInTransaction && !isCommit(sql),
        timeout,
      });
      if (isLostConnection(error) || isLostConnection(outcome)) this.#poison(outcome);
      throw outcome;
    }
  }

  #track(sql: string): void {
    if (isBegin(sql)) this.#isInTransaction = true;
    else if (isEnd(sql)) this.#endTransaction();
  }

  #poison(outcome: unknown): void {
    this.#isBroken = true;
    this.#poisonedBy = outcome instanceof Error ? outcome : new Error(String(outcome));
    this.connection.destroy();
  }

  #endTransaction(): void {
    this.#isInTransaction = false;
    this.#longTimeout = undefined;
  }
}
