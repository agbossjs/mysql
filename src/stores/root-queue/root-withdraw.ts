import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import { z } from "zod";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { rootOf } from "./root-rows.js";

/**
 * Withdrawing queued roots (agbossjs/agboss#1614): each read `FOR UPDATE` while it is `queued` and removed in the same
 * transaction, so a claim and a withdrawal of one row never both win — the claimer's lock is waited for, and the
 * statement's own `status = 'queued'` is read again on the row it then finds. A row with a business key is kept
 * `Cancelled` with no payload (a replay finds it); any other is removed. Every write names one row by its key.
 */

/**
 * The keys of a thread's queued roots, the tenant's own and no other's, in one order whoever asks; read without a lock. A
 * locking read by the thread would lock the entry of the secondary index first and the row second, while a claim holds the
 * row and its update then writes that index: a deadlock, which nothing retries. Each row is locked by its key instead.
 */
const KEYS_OF_THREAD = `SELECT execution_id FROM agboss_root_execution_queue
  WHERE tenant_id = ? AND thread_id = ? AND status = 'queued' ORDER BY execution_id`;

const Key = z.object({ execution_id: z.string() });

/** One queued root, locked. */
const LOCK_OF_ROOT = `SELECT * FROM agboss_root_execution_queue
  WHERE tenant_id = ? AND execution_id = ? AND status = 'queued' FOR UPDATE`;

const DELETE_ROOT =
  "DELETE FROM agboss_root_execution_queue WHERE tenant_id = ? AND execution_id = ?";

const CANCEL_ROOT = `UPDATE agboss_root_execution_queue SET status = ?, payload = NULL, ended_at = ?
  WHERE tenant_id = ? AND execution_id = ?`;

/** A queued row removed — or, with a business key, kept `Cancelled` with no payload. */
async function withdrawn(client: Queryable, root: QueuedRootExecution, at: number): Promise<void> {
  const key = [root.tenantId, root.executionId];
  if (root.idempotencyKeyDigest === undefined) await changesOf(client, DELETE_ROOT, key);
  else await changesOf(client, CANCEL_ROOT, [ExecutionRecordStatus.Cancelled, at, ...key]);
}

/** One root locked by its key and withdrawn if it is queued still; the row as it was, `undefined` when it is not. */
async function withdrawnByKey(
  client: Queryable,
  at: number,
  key: { readonly tenantId: string; readonly executionId: string },
): Promise<QueuedRootExecution | undefined> {
  const [row] = await rowsOf(client, LOCK_OF_ROOT, [key.tenantId, key.executionId]);
  if (row === undefined) return undefined;
  const root = rootOf(row);
  await withdrawn(client, root, at);
  return root;
}

/** The queued roots of a thread, withdrawn; the rows as they were. */
export async function withdrawnOfThread(
  client: Queryable,
  at: number,
  thread: { readonly tenantId: string; readonly threadId: string },
): Promise<readonly QueuedRootExecution[]> {
  const { tenantId, threadId } = thread;
  const found: QueuedRootExecution[] = [];
  for (const row of await rowsOf(client, KEYS_OF_THREAD, [tenantId, threadId])) {
    const executionId = Key.parse(row).execution_id;
    const root = await withdrawnByKey(client, at, { tenantId, executionId });
    if (root !== undefined) found.push(root);
  }
  return found;
}

/** One queued root, withdrawn; `true` when this call did. */
export const withdrawnRoot = async (
  client: Queryable,
  at: number,
  root: { readonly tenantId: string; readonly executionId: string },
): Promise<boolean> => (await withdrawnByKey(client, at, root)) !== undefined;
