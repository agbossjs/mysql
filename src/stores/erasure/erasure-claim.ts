import { ErasureInProgressError, ExecutionError, type ExecutionIdentity } from "@agboss/core";
import { erasedFencedOf } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { insertedUnlessDuplicate } from "../duplicate.js";
import { Flag } from "../rows.js";

/**
 * The claim of an execution id on MySQL (agbossjs/agboss#1471, ADR-0037), in one transaction under
 * the tenant's shared erasure lock (`underClaimLock`: an erasure opening waits for the claim, or the
 * claim reads its block), refused while an unfinished erasure blocks the keys it is given OR the keys its root's fence
 * row carries, refused for good once the root's fence row says erased, the id kept once with the tree
 * it belongs to, the tree's fence row carrying the owner and thread it was started for. A claim that
 * names another owner's thread is refused (`ThreadOwnerMismatch`).
 */

interface StartKeys {
  readonly tenantId: string;
  readonly ownerId: string | undefined;
  readonly threadId: string | undefined;
}

/** Whether an unfinished erasure blocks a start with these keys. A key a start lacks matches nothing. */
const BLOCKED = `SELECT 1 AS found FROM agboss_erasure_blocks WHERE tenant_id = ?
  AND (kind = 'tenant' OR (kind = 'owner' AND ? IS NOT NULL AND owner_id = ?)
    OR (kind = 'thread' AND ? IS NOT NULL AND thread_id = ?)) LIMIT 1`;

/** Whether an unfinished erasure blocks these keys (read in the caller's transaction, under the tenant's shared lock). */
export const isStartBlocked = async (client: Queryable, start: StartKeys): Promise<boolean> => {
  const owner = start.ownerId ?? null;
  const thread = start.threadId ?? null;
  const found = await firstRowOf(client, BLOCKED, [start.tenantId, owner, owner, thread, thread]);
  return found !== undefined;
};

const FenceRow = z.object({
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  is_erased: Flag,
});

/** The root's fence row as the claim reads it; `undefined` when the tree has none yet. */
async function fenceOf(client: Queryable, tenantId: string, root: string) {
  const row = await firstRowOf(
    client,
    `SELECT owner_id, thread_id, erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
     WHERE tenant_id = ? AND root_execution_id = ?`,
    [tenantId, root],
  );
  return row === undefined ? undefined : FenceRow.parse(row);
}

const OwnerRow = z.object({ owner: z.string().nullable() });

/** Refuses a claim that names another owner's thread (no thread row, or one with no owner: not another's). */
async function assertOwnThread(client: Queryable, identity: ExecutionIdentity): Promise<void> {
  const { ownerId, threadId } = identity;
  if (ownerId === undefined || threadId === undefined) return;
  const row = await firstRowOf(
    client,
    "SELECT owner FROM agboss_threads WHERE tenant_id = ? AND id = ?",
    [identity.tenantId, threadId],
  );
  const owner = row === undefined ? null : OwnerRow.parse(row).owner;
  if (owner !== null && owner !== ownerId)
    throw new ExecutionError.ThreadOwnerMismatch({
      message: `Thread "${threadId}" belongs to another owner`,
      details: { thread: threadId },
    });
}

async function assertClaimable(
  client: Queryable,
  identity: ExecutionIdentity,
  root: string,
): Promise<void> {
  const { tenantId, ownerId, threadId } = identity;
  await assertOwnThread(client, identity);
  const fence = await fenceOf(client, tenantId, root);
  if (fence?.is_erased === true)
    throw erasedFencedOf({
      scopeKey: "claim",
      tenantId,
      leaseExecutionId: identity.executionId,
      rootExecutionId: root,
      token: 0,
      name: "claimExecutionId",
    });
  const rootKeys = {
    tenantId,
    ownerId: fence?.owner_id ?? undefined,
    threadId: fence?.thread_id ?? undefined,
  };
  if (
    (await isStartBlocked(client, { tenantId, ownerId, threadId })) ||
    (await isStartBlocked(client, rootKeys))
  )
    throw new ErasureInProgressError();
}

/** The id kept once (`insertedUnlessDuplicate`: `false` for one already kept). */
const SAVE_ID = `INSERT INTO agboss_execution_ids (execution_id, tenant_id, root_execution_id)
  VALUES (?, ?, ?)`;

/** The fence row is born by a claim that carries a key; a child's keys go on its root's row, kept where the row has them. */
const KEYED_FENCE = `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id)
  VALUES (?, ?, ?, ?) AS incoming
  ON DUPLICATE KEY UPDATE owner_id = COALESCE(agboss_tree_fences.owner_id, incoming.owner_id),
    thread_id = COALESCE(agboss_tree_fences.thread_id, incoming.thread_id)`;

/** The claim, in a transaction under the tenant's claim lock (`underClaimLock`): `true` when the id is new. */
export async function claimedWithKeys(
  client: Queryable,
  identity: ExecutionIdentity,
): Promise<boolean> {
  const root = identity.rootExecutionId ?? identity.executionId;
  const { tenantId, ownerId, threadId } = identity;
  await assertClaimable(client, identity, root);
  const claimed = await insertedUnlessDuplicate(client, SAVE_ID, [
    identity.executionId,
    tenantId,
    root,
  ]);
  if (ownerId !== undefined || threadId !== undefined)
    await changesOf(client, KEYED_FENCE, [tenantId, root, ownerId ?? null, threadId ?? null]);
  return claimed;
}

/**
 * A start with these keys refused while an unfinished erasure blocks them (agbossjs/agboss#1471, D25):
 * the write that records a tenant's mesh request or a direct A2A message or task checks it in its own
 * transaction, under the tenant's shared erasure lock (`underClaimLock`), so an erasure opening either waits for the
 * write or is read by it.
 */
export async function assertNotBlocked(
  client: Queryable,
  start: {
    readonly tenantId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
  },
): Promise<void> {
  if (
    await isStartBlocked(client, {
      tenantId: start.tenantId,
      ownerId: start.ownerId,
      threadId: start.threadId,
    })
  )
    throw new ErasureInProgressError();
}
