import type { SchemaSetup } from "@agboss/core/stores";
import { MySqlSettingsError } from "../errors.js";

/** The pool's size when the driver gives no `poolSize`. */
export const DEFAULT_POOL_SIZE = 10;

/** The largest pool one instance opens: a MySQL server's `max_connections` is 151 by default. */
export const MAX_POOL_SIZE = 100;

/**
 * How long a store command may run when the driver gives no `commandTimeout` (agbossjs/agboss#928),
 * in ms: below the framework's own 15 s bound, so a command that does not answer ends as
 * `StoreError.CallTimeout` with the driver's error as its cause, never as the framework's give-up.
 * The server bounds a row-lock wait by it (`innodb_lock_wait_timeout`, whole seconds, rounded up)
 * and a read (`max_execution_time`); the client gives up on a silent server a second later.
 */
export const DEFAULT_COMMAND_TIMEOUT = 10_000;

/**
 * How long a retention's delete (`delete…Before`) may run (agbossjs/agboss#928), in ms: 5 minutes,
 * the framework's own bound of those calls.
 */
export const LONG_COMMAND_TIMEOUT = 300_000;

/**
 * How long a session may sit idle when the driver gives no `idleInTransactionTimeout`
 * (agbossjs/mysql#4, agbossjs/agboss#928, #909), in ms: the server ends a session that sent nothing
 * for that long (`wait_timeout`, whole seconds, rounded up) and rolls its transaction back, freeing
 * its row locks. MySQL has no bound of a session idle inside a transaction alone (PostgreSQL's
 * `idle_in_transaction_session_timeout`): a frozen or abandoned lease holder inside a fencing
 * transaction would hold the lease row's lock until its TCP connection died, and `requestCancel` and
 * a takeover wait on that row (`app.cancel` is bounded at 15 s), so the default is 10 s, not the
 * lease. A fenced work that idles longer between its statements is ended: its COMMIT's answer is
 * lost (`StoreError.OutcomeUnknown`) and the tree is handed over. An idle connection of the pool is
 * ended by the same bound and opened again when it is next needed.
 */
export const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT = 10_000;

/** The range of a command timeout, in ms. */
export const MIN_COMMAND_TIMEOUT = 100;
export const MAX_COMMAND_TIMEOUT = 30_000;

/** The default `tablePrefix`: the tables are `agboss_*`. */
export const DEFAULT_TABLE_PREFIX = "";

/**
 * A table prefix the stores accept (agbossjs/mysql#2 spec 1): lowercase letters, digits and `_`, at
 * most 32 — the longest table name (`agboss_fenced_effect_business_results`, 37) stays under MySQL's
 * 64. Nothing else, so the prefix reads the same in every statement and never needs quoting.
 */
const TABLE_PREFIX = /^[a-z0-9_]{0,32}$/u;

/** What one application instance's connection is made of. */
export interface MySqlConnectionSettings {
  /** The database: `mysql://user:password@host:3306/database`. */
  readonly url: string;
  /**
   * The prefix of the stores' tables (`billing_` → `billing_agboss_execution_leases`): two
   * applications in one database, each under its own. Default none.
   */
  readonly tablePrefix?: string;
  /** The most connections the instance's pool opens (default `DEFAULT_POOL_SIZE`, 10). */
  readonly poolSize?: number;
  /**
   * How long a store command may run, in ms (agbossjs/agboss#928; default
   * `DEFAULT_COMMAND_TIMEOUT`, 10 000; 100 to 30 000). A command past it fails as
   * `StoreError.CallTimeout`, its outcome unknown.
   */
  readonly commandTimeout?: number;
  /**
   * How long a session may sit idle, inside a transaction or not, in ms (agbossjs/mysql#4; default
   * `DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT`, 10 000; 100 to 30 000): the server's `wait_timeout`, whole
   * seconds, rounded up.
   */
  readonly idleInTransactionTimeout?: number;
  /** What the start does with the schema (default `SchemaSetup.Check`). */
  readonly schemaSetup?: SchemaSetup;
  /**
   * A start with `SchemaSetup.MigrateOnStart` migrates although an execution lease is live
   * (agbossjs/agboss#1104): a script's or a test's switch — the driver never sets it, `agboss migrate
   * db --allow-live-leases` is the command's.
   */
  readonly allowLiveLeases?: boolean;
}

/** `prefix` when the stores accept it (`TABLE_PREFIX`), else `MySqlSettingsError`. */
export function checkedTablePrefixOf(prefix: string | undefined): string {
  if (prefix === undefined) return DEFAULT_TABLE_PREFIX;
  if (!TABLE_PREFIX.test(prefix))
    throw new MySqlSettingsError({
      message:
        "the table prefix must be at most 32 lowercase letters, digits and _ (e.g. billing_)",
    });
  return prefix;
}

/**
 * `value` when it is a whole number of ms from `MIN_COMMAND_TIMEOUT` to `MAX_COMMAND_TIMEOUT`, else
 * `MySqlSettingsError` naming `field`: 0 waits forever, which the stores never do.
 */
export function checkedTimeoutOf(field: string, value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (Number.isInteger(value) && value >= MIN_COMMAND_TIMEOUT && value <= MAX_COMMAND_TIMEOUT)
    return value;
  throw new MySqlSettingsError({
    message: `${field} must be a whole number of milliseconds from ${String(MIN_COMMAND_TIMEOUT)} to ${String(MAX_COMMAND_TIMEOUT)}, got ${String(value)}`,
  });
}

/** `size` when it is a whole number from 1 to `MAX_POOL_SIZE`, else `MySqlSettingsError`. */
export function checkedPoolSizeOf(size: number | undefined): number {
  if (size === undefined) return DEFAULT_POOL_SIZE;
  if (Number.isInteger(size) && size >= 1 && size <= MAX_POOL_SIZE) return size;
  throw new MySqlSettingsError({
    message: `poolSize must be a whole number from 1 to ${String(MAX_POOL_SIZE)}, got ${String(size)}`,
  });
}
