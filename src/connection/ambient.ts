import { AsyncLocalStorage } from "node:async_hooks";
import { IdempotencyError } from "@agboss/core";
import type { Answer, Parameters, Session } from "./session.js";

/**
 * The transaction of the `runOnce` the caller is inside of (agbossjs/agboss#1317c): the effect's
 * work is handed no transaction and writes through its connection's `requireTransaction()`, so an
 * uncaught error rolls the business rows back with the result. The transaction travels with the
 * work's async context, per connection (another connection's work is never inside this one's).
 */

/** An effect's transaction as an application writes through it: its statements run as written. */
export interface MySqlTransaction {
  /** Runs `sql` (`?` placeholders) with `parameters` in the effect's transaction. */
  query(sql: string, parameters?: Parameters): Promise<Answer>;
}

interface Ambient {
  readonly owner: object;
  readonly transaction: MySqlTransaction;
}

const STORAGE = new AsyncLocalStorage<readonly Ambient[]>();

/** The transactions outside any run: none. */
// Stryker disable next-line ArrayDeclaration: an entry here is no owner's transaction, never found by `findLast`
const NONE: readonly Ambient[] = [];

/** Runs `work` with `session` as `owner`'s transaction for everything it awaits. */
export function withAmbientTransaction<TResult>(
  owner: object,
  session: Session,
  work: () => Promise<TResult>,
): Promise<TResult> {
  const transaction: MySqlTransaction = {
    query: (sql, parameters) => session.runVerbatim(sql, parameters),
  };
  return STORAGE.run([...(STORAGE.getStore() ?? NONE), { owner, transaction }], work);
}

/** `owner`'s transaction of the `runOnce` the caller is inside of; `IdempotencyError.OutsideTransaction` outside one. */
export function requiredTransaction(owner: object): MySqlTransaction {
  const found = STORAGE.getStore()?.findLast((each) => each.owner === owner);
  if (found !== undefined) return found.transaction;
  throw new IdempotencyError.OutsideTransaction({
    message:
      "requireTransaction() was called outside an Idempotency.runOnce on this connection: a repository takes the effect's transaction only inside `execute`, with a MySQL fenced-effect store listed",
  });
}

/**
 * The transaction of the `runOnce` the caller is inside of, on whichever connection (agbossjs/mysql#3, #1459): for an
 * application's `@Action`/`@Tool` service or repository that holds no `MySqlConnection` of its own — its business rows
 * commit with the effect's result, the lease and the cancel and erasure checks, or roll back with them.
 * `IdempotencyError.OutsideTransaction` outside one.
 */
export function requireMySqlTransaction(): MySqlTransaction {
  const found = STORAGE.getStore()?.at(-1);
  if (found !== undefined) return found.transaction;
  return requiredTransaction({});
}
