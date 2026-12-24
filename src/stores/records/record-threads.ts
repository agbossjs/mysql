import { ExecutionError, type Clock, type IdGenerator, type NewThread } from "@agboss/core";
import { idGeneratorNameOf } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import type { MySqlPool } from "../../connection/pool.js";
import { Flag } from "../rows.js";
import { isDuplicateKey } from "../duplicate.js";

/** Threads: their creation, their owners and the restart of a swept one (agbossjs/agboss#550, #1303c). */

const OwnerRow = z.object({ owner: z.string().nullable(), is_swept: Flag });

/**
 * A new thread: `true` when this insert made it, `false` when the tenant has the id already (the
 * primary key refuses it). A caller's own thread id may be created twice at once: the first insert
 * keeps it (and its owner).
 */
export async function createThread(
  database: Queryable,
  thread: NewThread,
  id: string,
  now: Date,
): Promise<boolean> {
  try {
    await changesOf(
      database,
      `INSERT INTO agboss_threads (tenant_id, id, workflow, owner, created_at, last_active_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [thread.tenantId, id, thread.workflow, thread.ownerId ?? null, now.getTime(), now.getTime()],
    );
    return true;
  } catch (error) {
    if (isDuplicateKey(error)) return false;
    throw error;
  }
}

/** The thread's row locked for the transaction: its owner and whether it was swept. */
const LOCK_THREAD_ROW =
  "SELECT owner, is_swept FROM agboss_threads WHERE tenant_id = ? AND id = ? FOR UPDATE";

/**
 * A caller's own id the tenant already has: kept as it is — except a swept thread (#1303c), fail
 * closed: a different caller, or one naming no owner, is refused; its owner restarts it (the one
 * place the tombstone is cleared). The row is locked, so two restarts take turns.
 */
export async function claimExisting(
  pool: MySqlPool,
  claim: {
    readonly tenantId: string;
    readonly threadId: string;
    readonly ownerId?: string | undefined;
  },
  now: Date,
): Promise<void> {
  await pool.inTransaction(async (client) => {
    const row = await firstRowOf(client, LOCK_THREAD_ROW, [claim.tenantId, claim.threadId]);
    if (row === undefined) return;
    const { owner, is_swept: isSwept } = OwnerRow.parse(row);
    if (!isSwept) return;
    if ((owner ?? undefined) !== claim.ownerId)
      throw new Error("the thread belongs to another owner: it is not created again");
    await changesOf(
      client,
      "UPDATE agboss_threads SET is_swept = 0, last_active_at = ? WHERE tenant_id = ? AND id = ?",
      [now.getTime(), claim.tenantId, claim.threadId],
    );
  });
}

/**
 * A caller's own thread id: created, or — the tenant has it already — kept as it is, except a swept
 * one (#1303c), which only its owner restarts.
 */
export async function createOwnThread(
  pool: MySqlPool,
  thread: NewThread,
  id: string,
  now: Date,
): Promise<void> {
  if (await createThread(pool, thread, id, now)) return;
  await claimExisting(
    pool,
    { tenantId: thread.tenantId, threadId: id, ownerId: thread.ownerId },
    now,
  );
}

/** The thread's owner (`owner: undefined`: created without one); `undefined` when there is no such thread. */
export async function threadOwnerOf(
  database: Queryable,
  workflow: string,
  tenantId: string,
  threadId: string,
): Promise<{ readonly owner: string | undefined; readonly isSwept?: true } | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT owner, is_swept FROM agboss_threads WHERE tenant_id = ? AND id = ? AND workflow = ?`,
    [tenantId, threadId, workflow],
  );
  if (row === undefined) return undefined;
  const { owner, is_swept: isSwept } = OwnerRow.parse(row);
  // a swept thread is the owner's emptied tombstone: only its owner may restart it
  return { owner: owner ?? undefined, ...(isSwept ? { isSwept: true as const } : {}) };
}

/** How many minted ids a new thread tries before it gives up (agbossjs/agboss#550). */
const MINTED_THREAD_TRIES = 100;

/**
 * A new thread (agbossjs/agboss#550): a caller's own id is kept as it is (the first one keeps it); a minted one the
 * tenant has already — an `IdGenerator` that repeats its ids — is never handed out: the next one is minted, at most
 * `MINTED_THREAD_TRIES` times, then `ExecutionError.ThreadIdsExhausted` (agbossjs/agboss#613).
 */
export async function createThreadOf(
  pool: MySqlPool,
  thread: NewThread,
  ids: { readonly clock: Clock; readonly idGenerator: IdGenerator },
): Promise<string> {
  if (thread.threadId !== undefined) {
    await createOwnThread(pool, thread, thread.threadId, ids.clock.now());
    return thread.threadId;
  }
  for (let tries = 0; tries < MINTED_THREAD_TRIES; tries += 1) {
    const id = ids.idGenerator.newThreadId();
    if (await createThread(pool, thread, id, ids.clock.now())) return id;
  }
  throw new ExecutionError.ThreadIdsExhausted({
    generator: idGeneratorNameOf(ids.idGenerator),
    tries: MINTED_THREAD_TRIES,
  });
}
