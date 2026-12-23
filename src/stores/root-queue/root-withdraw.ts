import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { rootOf } from "./root-rows.js";

/**
 * Withdrawing queued roots (agbossjs/agboss#1614): each read `FOR UPDATE` while it is `queued` and removed in the same
 * transaction, so a claim and a withdrawal of one row never both win — the claimer's lock is waited for, and the
 * statement's own `status = 'queued'` is read again on the row it then finds. A row with a business key is kept
 * `Cancelled` with no payload (a replay finds it); any other is removed. Every write names one row by its key.
 */

/** The queued roots of a thread, locked; the tenant's own and no other's. */
const LOCK_OF_THREAD = `SELECT * FROM agboss_root_execution_queue
  WHERE tenant_id = ? AND thread_id = ? AND status = 'queued' FOR UPDATE`;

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

/** The queued roots of a thread, withdrawn; the rows as they were. */
export async function withdrawnOfThread(
  client: Queryable,
  at: number,
  thread: { readonly tenantId: string; readonly threadId: string },
): Promise<readonly QueuedRootExecution[]> {
  const rows = (await rowsOf(client, LOCK_OF_THREAD, [thread.tenantId, thread.threadId])).map(
    rootOf,
  );
  for (const row of rows) await withdrawn(client, row, at);
  return rows;
}

/** One queued root, withdrawn; `true` when this call did. */
export async function withdrawnRoot(
  client: Queryable,
  at: number,
  root: { readonly tenantId: string; readonly executionId: string },
): Promise<boolean> {
  const [row] = await rowsOf(client, LOCK_OF_ROOT, [root.tenantId, root.executionId]);
  if (row === undefined) return false;
  await withdrawn(client, rootOf(row), at);
  return true;
}
