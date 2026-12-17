import { StoreError, StoreOutcomeSource } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";

/**
 * Which errors of a statement leave its outcome unknown (agbossjs/agboss#928, #1017). A statement
 * that did not answer, or whose answer was lost, may have taken effect: the framework never takes
 * it as done and never as not done — under a lease the holder hands the tree over.
 *
 * - a command timeout — the client's own (mysql2's `timeout`, `PROTOCOL_SEQUENCE_TIMEOUT`), the
 *   server's lock wait (`ER_LOCK_WAIT_TIMEOUT`, 1205) or read bound (`max_execution_time`, 3024) —
 *   is `StoreError.CallTimeout` (source `Command`), whatever the statement;
 * - a COMMIT, or a write outside a transaction, is known failed only when the server answered an
 *   error that proves the statement had no effect (agbossjs/mysql#4, agbossjs/agboss#1017 23c): a
 *   non-fatal error of a server `errno` whose SQLSTATE class is a refusal of the statement itself —
 *   21 cardinality, 22 data, 23 integrity (a duplicate key), 25 transaction state, 40 rolled back (a
 *   deadlock), 42 syntax or access, 44 check option — or a CHECK constraint (`ER_CHECK_CONSTRAINT_VIOLATED`,
 *   3819, of the generic class HY000). Anything else — the connection lost, a socket error, a fatal
 *   protocol error, an error of the generic class HY000 (`ER_ERROR_DURING_COMMIT`, a proxy's
 *   "backend lost" after it forwarded the COMMIT) or 08S01 (the network) — is
 *   `StoreError.OutcomeUnknown` (source `Transport`): a whitelist, so an answer nobody foresaw never
 *   undoes a write that committed;
 * - any error of a statement inside a transaction before its COMMIT (the transaction is rolled
 *   back), or of a read: known, as it is.
 */

/** The server errors that end a statement on a timer. */
const TIMEOUT_ERRNOS: ReadonlySet<unknown> = new Set<unknown>([1205, 3024]);

/** mysql2's client-side timeout of a query. */
const CLIENT_TIMEOUT_CODE = "PROTOCOL_SEQUENCE_TIMEOUT";

/** The SQLSTATE classes of a server's refusal of the statement itself: proof it had no effect. */
const REFUSAL_CLASSES: ReadonlySet<string> = new Set(["21", "22", "23", "25", "40", "42", "44"]);

/** Refusals of the generic class HY000 that still prove no effect: a CHECK constraint (3819). */
const REFUSAL_ERRNOS: ReadonlySet<unknown> = new Set<unknown>([3819]);

const propertyOf = (error: unknown, name: string): unknown =>
  error instanceof Error ? Reflect.get(error, name) : undefined;

/** A command timeout of any kind. */
export const isCommandTimeout = (error: unknown): boolean =>
  propertyOf(error, "code") === CLIENT_TIMEOUT_CODE ||
  TIMEOUT_ERRNOS.has(propertyOf(error, "errno"));

/** mysql2's own client-side timeout: the connection is stuck on the statement. */
export const isClientTimeout = (error: unknown): boolean =>
  propertyOf(error, "code") === CLIENT_TIMEOUT_CODE;

/** Whether the server answered `error` for the statement itself: proof it had no effect. */
export function isServerAnswer(error: unknown): boolean {
  const errno = propertyOf(error, "errno");
  const sqlState = propertyOf(error, "sqlState");
  if (propertyOf(error, "fatal") === true || typeof errno !== "number") return false;
  if (REFUSAL_ERRNOS.has(errno)) return true;
  return typeof sqlState === "string" && REFUSAL_CLASSES.has(sqlState.slice(0, 2));
}

/**
 * The server's notice that it ended the session for inactivity (`ER_CLIENT_INTERACTION_TIMEOUT`,
 * 4031, the idle bound): sent before the statement that reads it, which the server never ran.
 */
const ER_CLIENT_INTERACTION_TIMEOUT = 4031;

/** Whether `error` proves its statement never reached a live session: the server had ended it before. */
export const isEndedBefore = (error: unknown): boolean =>
  propertyOf(error, "errno") === ER_CLIENT_INTERACTION_TIMEOUT;

/** Whether the connection is past use after `error` (lost, stuck or of unknown state). */
export const isLostConnection = (error: unknown): boolean =>
  propertyOf(error, "fatal") === true ||
  isClientTimeout(error) ||
  isClientTimeout(propertyOf(error, "cause")) ||
  isEndedBefore(error) ||
  error instanceof StoreError.OutcomeUnknown;

/** A statement that is not a write: a read, or a session command with no effect on the data. */
const NO_EFFECT = /^\s*(?:select|show|set|start|begin|rollback|do)\b/iu;

/** Whether `sql` is a COMMIT. */
export const isCommit = (sql: string): boolean => /^\s*commit\b/iu.test(sql);

/** The first words of `sql`, to name the operation in an error. */
export const operationOf = (sql: string): string =>
  sql.trim().split(/\s+/u).slice(0, 3).join(" ").slice(0, 60);

/** What a statement was when it failed. */
export interface FailedStatement {
  readonly sql: string;
  /** Whether its connection was inside an explicit transaction. */
  readonly isInTransaction: boolean;
  /** The command timeout the statement ran under, in ms. */
  readonly timeout: number;
}

/** `error` as it is, or as the store error of a timeout or an unknown outcome it is read as. */
export function outcomeOf(error: unknown, statement: FailedStatement): unknown {
  const operation = operationOf(statement.sql);
  if (isCommandTimeout(error))
    return new StoreError.CallTimeout({
      store: "MySqlConnection",
      operation,
      timeout: statement.timeout as Milliseconds,
      source: StoreOutcomeSource.Command,
      cause: error,
    });
  const isEffectful =
    isCommit(statement.sql) || (!statement.isInTransaction && !NO_EFFECT.test(statement.sql));
  if (isEffectful && !isServerAnswer(error))
    return new StoreError.OutcomeUnknown({
      store: "MySqlConnection",
      operation,
      source: StoreOutcomeSource.Transport,
      cause: error,
    });
  return error;
}
