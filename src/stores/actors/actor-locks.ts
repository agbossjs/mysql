import { firstRowOf, type Queryable } from "../../connection/query.js";
import { insertedUnlessDuplicate } from "../duplicate.js";

/**
 * The tenant's actor lock (agbossjs/agboss#1471, agbossjs/mysql#3): the tenant's row of `agboss_actor_locks`, held to
 * the end of the caller's transaction — SHARED by every write of an actor-bearing row (it reads the rewrites under it),
 * EXCLUSIVE by an anonymisation that records a rewrite. PostgreSQL holds an advisory transaction lock; MySQL's
 * `GET_LOCK` is a session's and has no shared mode, so the lock is a row, seeded when there is none. The exclusive side
 * is a `NOWAIT` try, retried after a pause on the database's clock, never a queued wait: no write ever waits behind an
 * anonymisation that waits itself, and the exclusive lock is got only once every write that read the rewrites before
 * it has ended. Neither side ever upgrades a shared lock to an exclusive one.
 */

/** The locks of the two sides: constants of their own, so the mutation shard drops each. */
const SHARED = "FOR SHARE";
const EXCLUSIVE_TRY = "FOR UPDATE NOWAIT";

const READ_SHARED = `SELECT 1 AS one FROM agboss_actor_locks WHERE tenant_id = ? ${SHARED}`;
const TRY_EXCLUSIVE = `SELECT 1 AS one FROM agboss_actor_locks WHERE tenant_id = ? ${EXCLUSIVE_TRY}`;
const SEED = "INSERT INTO agboss_actor_locks (tenant_id) VALUES (?)";

/** MySQL's answer to a `NOWAIT` locking read of a row another transaction holds (`ER_LOCK_NOWAIT`). */
const ER_LOCK_NOWAIT = 3572;

/**
 * The tenant's actor lock, shared: held to the end of the transaction. A tenant with no lock row has it seeded by
 * `seeder` — an autocommit statement of its own, never the caller's transaction: an insert's exclusive lock held to
 * the caller's commit would make every other write of the tenant wait for it. A row gone again before the read (a
 * tenant's erasure) fails the write closed.
 */
export async function lockedSharedForActors(
  client: Queryable,
  seeder: Queryable,
  tenantId: string,
): Promise<void> {
  if ((await firstRowOf(client, READ_SHARED, [tenantId])) !== undefined) return;
  await insertedUnlessDuplicate(seeder, SEED, [tenantId]);
  if ((await firstRowOf(client, READ_SHARED, [tenantId])) === undefined)
    throw new Error(`the actor lock row of tenant ${tenantId} is gone: the write is refused`);
}

/** How long an anonymisation waits for the writes in flight before it gives up (the erasure's recovery retries it). */
export const ACTOR_LOCK_TRIES = 600;
export const ACTOR_LOCK_PAUSE_MS = 50;

/** Whether `error` is the refusal of a `NOWAIT` read: the row is locked by another transaction. */
const isLockedNow = (error: unknown): boolean =>
  error instanceof Error && Reflect.get(error, "errno") === ER_LOCK_NOWAIT;

/** What one try of the exclusive lock found: the lock got, or no row to lock; `undefined`: another transaction holds it. */
type Try = "got" | "absent" | undefined;

async function triedExclusive(client: Queryable, tenantId: string): Promise<Try> {
  try {
    return (await firstRowOf(client, TRY_EXCLUSIVE, [tenantId])) === undefined ? "absent" : "got";
  } catch (error) {
    if (isLockedNow(error)) return undefined;
    throw error;
  }
}

/**
 * The tenant's actor lock, exclusive, by try-lock: `true` once got, `false` after `tries` refusals. The row is seeded
 * by `seeder` (an autocommit statement of its own, so the caller's transaction holds no insert lock while it tries).
 */
export async function lockedExclusiveForActors(
  client: Queryable,
  seeder: Queryable,
  tenantId: string,
  tries = ACTOR_LOCK_TRIES,
): Promise<boolean> {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    let found = await triedExclusive(client, tenantId);
    // a tenant whose lock row is not seeded yet: seeded, then tried again at once (the same attempt)
    if (found === "absent") {
      await insertedUnlessDuplicate(seeder, SEED, [tenantId]);
      found = await triedExclusive(client, tenantId);
    }
    if (found === "got") return true;
    // the wait is the database's: no timer of the process (the clock is the application's)
    await firstRowOf(client, "SELECT SLEEP(?) AS slept", [ACTOR_LOCK_PAUSE_MS / 1000]);
  }
  return false;
}
