import { createHash } from "node:crypto";
import { z } from "zod";
import type { Statements } from "./history.js";

/**
 * The lock every migration run takes (agbossjs/mysql#3 AC1): a MySQL user-level lock (`GET_LOCK`)
 * of the run's own connection, one per database and table prefix — of two runs on one database and
 * prefix, one waits for the other, then finds nothing left to apply; two prefixes migrate side by
 * side. The lock is the session's: a DDL statement's implicit commit does not release it, the end of
 * the session does (a run whose process dies frees it at once).
 */

/** How long one `GET_LOCK` waits, in seconds, before the run looks at its signal and waits again. */
export const LOCK_WAIT_SECONDS = 30;

/** The start of every migration lock's name. */
const LOCK_PREFIX = "agboss_migrate_";

/** MySQL's longest user-level lock name. */
const LOCK_NAME_LIMIT = 64;

/** Takes the lock: 1 taken, 0 the wait timed out, `NULL` an error of the server. */
export const TAKE_LOCK = "SELECT GET_LOCK(?, ?) AS got";

/** Releases the lock the session holds. */
export const RELEASE_LOCK = "SELECT RELEASE_LOCK(?) AS released";

const LockRow = z.object({ got: z.number().nullable() });

/**
 * The lock's name for `database` and `prefix`: `agboss_migrate_` and the SHA-256 of both (a NUL
 * between them), cut to MySQL's 64 characters — a database name alone may be 64 long, so the names
 * themselves never fit.
 */
export function lockNameOf(database: string, prefix: string): string {
  const hash = createHash("sha256").update(`${database}\0${prefix}`).digest("hex");
  return `${LOCK_PREFIX}${hash.slice(0, LOCK_NAME_LIMIT - LOCK_PREFIX.length)}`;
}

/** How a run waits for the lock: its name, each wait's length, the signal that stops the waiting. */
export interface LockRequest {
  readonly name: string;
  readonly waitSeconds: number;
  readonly signal: AbortSignal | undefined;
}

/**
 * Waits for the lock until the session holds it: each `GET_LOCK` waits `waitSeconds`, and a wait
 * that timed out is tried again once the signal was looked at (aborted → the run stops, holding
 * nothing). A `NULL` answer is the server's failure: the run fails.
 */
export async function takeLock(session: Statements, request: LockRequest): Promise<void> {
  for (;;) {
    request.signal?.throwIfAborted();
    const [row] = await session.rows(TAKE_LOCK, [request.name, request.waitSeconds]);
    const { got } = LockRow.parse(row);
    if (got === 1) return;
    if (got === null)
      throw new Error(`GET_LOCK('${request.name}') failed on the server: the run applied nothing`);
  }
}

/**
 * `work` while the session holds the lock, released after it on the same session. When the work
 * fails, its own error is what the run answers (a release that fails too is dropped: the run ends
 * the session right after, which releases the lock); when it succeeded, a release that fails fails
 * the run — nothing is taken as done that did not end cleanly.
 */
export async function underLock<TResult>(
  session: Statements,
  request: LockRequest,
  work: () => Promise<TResult>,
): Promise<TResult> {
  await takeLock(session, request);
  let result: TResult;
  try {
    result = await work();
  } catch (error) {
    await session.rows(RELEASE_LOCK, [request.name]).catch(() => undefined);
    throw error;
  }
  await session.rows(RELEASE_LOCK, [request.name]);
  return result;
}
