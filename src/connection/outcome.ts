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
 * - a COMMIT, or a write outside a transaction, is known failed only when the server answered with
 *   an error of the statement (a non-fatal error carrying a server `errno`, not one of the errors
 *   that leave the commit itself in doubt); any other error — the connection lost, a socket error,
 *   a fatal protocol error — is `StoreError.OutcomeUnknown` (source `Transport`);
 * - any error of a statement inside a transaction before its COMMIT (the transaction is rolled
 *   back), or of a read: known, as it is.
 */

/** The server errors that end a statement on a timer. */
const TIMEOUT_ERRNOS: ReadonlySet<unknown> = new Set<unknown>([1205, 3024]);

/** mysql2's client-side timeout of a query. */
const CLIENT_TIMEOUT_CODE = "PROTOCOL_SEQUENCE_TIMEOUT";

/**
 * Server errors that do not prove a COMMIT did not happen: `ER_ERROR_DURING_COMMIT` (1180),
 * `ER_ERROR_DURING_ROLLBACK` (1181), and the client's "server gone" pair (2006, 2013) — mysql2
 * marks those fatal too.
 */
const DOUBTFUL_ERRNOS: ReadonlySet<unknown> = new Set<unknown>([1180, 1181, 2006, 2013]);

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
  return (
    propertyOf(error, "fatal") !== true &&
    typeof errno === "number" &&
    errno >= 1000 &&
    !DOUBTFUL_ERRNOS.has(errno) &&
    typeof propertyOf(error, "sqlState") === "string"
  );
}

/** Whether the connection is past use after `error` (lost, stuck or of unknown state). */
export const isLostConnection = (error: unknown): boolean =>
  propertyOf(error, "fatal") === true ||
  isClientTimeout(error) ||
  isClientTimeout(propertyOf(error, "cause")) ||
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
