import type {
  ExecutionTree,
  PendingSteer,
  SteerClaim,
  SteerRecorded,
  SteerRecording,
} from "@agboss/core";
import { erasedWriteOf } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../connection/query.js";
import { isStartBlocked } from "./erasure/erasure-claim.js";
import { Flag, jsonOf } from "./rows.js";
import { appendStatus, lastStatusOf, lockThread } from "./status-log.js";
import {
  assertSteerable,
  claimedSteerOf,
  pendingSteerOfText,
  steerStatusRowOf,
} from "./steer-rules.js";
import { lockedFence, TREE_WHERE, WRITE_LOCK, type Tree } from "./tree-fence.js";

/**
 * A tree's pending directive on MySQL (agbossjs/agboss#1529): the column `pending_steer` (`LONGTEXT`,
 * the JSON text of the directive, no actor) of its row of `agboss_tree_fences` (migration 0002).
 * Every write is one transaction. A recording runs under the tenant's shared erasure lock
 * (`underClaimLock`: an erasure opening waits for the steer, or the steer reads its block — as a
 * claim of an execution id), the fence row seeded and locked by one statement when there is none, or
 * locked `FOR UPDATE` — so a cancel, a stop, a hold or phase 2's `markErased` (each locking the same
 * row) either waits for the steer or is read by it — then, in the global lock order, the thread's
 * history lock (`appendStatus`). A claim and a clear are compare-and-sets under the same row lock.
 */

const FenceRow = z.object({
  is_erased: Flag,
  is_cancelled: Flag,
  is_stopped: Flag,
  is_held: Flag,
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  pending_steer: z.string().nullable(),
});

/** What a steer reads of the tree's row. */
const FENCE_COLUMNS = `erased_at IS NOT NULL AS is_erased, cancel_requested_at IS NOT NULL AS is_cancelled,
  stop_mode IS NOT NULL AS is_stopped, hold_reason IS NOT NULL AS is_held, owner_id, thread_id, pending_steer`;

/** The tree's row as a steer reads it; `lock` the row lock (none for a plain read). */
const fenceSql = (lock: string): string =>
  `SELECT ${FENCE_COLUMNS} FROM agboss_tree_fences ${TREE_WHERE} ${lock}`;

const LOCKED_FENCE = fenceSql(WRITE_LOCK);
const READ_FENCE = fenceSql("");

async function fenceOf(database: Queryable, tree: Tree, sql: string) {
  const row = await firstRowOf(database, sql, [tree.tenantId, tree.rootExecutionId]);
  return row === undefined ? undefined : FenceRow.parse(row);
}

/** The directive, written over the row's (`NULL` clears it); the row is there and locked. */
const WRITE_STEER = `UPDATE agboss_tree_fences SET pending_steer = ? ${TREE_WHERE}`;

/**
 * The owner and thread the steer names, kept where the row has none (a seed row the steer made): an
 * erasure by owner or thread finds the tree by them, so its directive never outlives it. A row's own
 * keys are never replaced.
 */
const KEEP_KEYS = `UPDATE agboss_tree_fences SET owner_id = COALESCE(owner_id, ?),
  thread_id = COALESCE(thread_id, ?) ${TREE_WHERE}`;

const written = (client: Queryable, tree: Tree, steer: PendingSteer | null): Promise<number> =>
  changesOf(client, WRITE_STEER, [
    steer === null ? null : jsonOf(steer),
    tree.tenantId,
    tree.rootExecutionId,
  ]);

/** The tree's directive, claimed or not; `undefined` when it has none. */
export async function pendingSteerOn(
  database: Queryable,
  tree: ExecutionTree,
): Promise<PendingSteer | undefined> {
  return pendingSteerOfText(
    (await fenceOf(database, tree, READ_FENCE))?.pending_steer ?? null,
    tree,
  );
}

/** `recordSteer` in the caller's transaction (under the tenant's claim lock): its checks, its write and its status-history row. */
export async function recordedSteer(
  client: Queryable,
  tree: ExecutionTree,
  recording: SteerRecording,
  at: Date,
): Promise<SteerRecorded> {
  const row = FenceRow.parse(await lockedFence(client, tree, FENCE_COLUMNS, WRITE_LOCK));
  await assertSteerable(tree, recording, row, (keys) => isStartBlocked(client, keys));
  const stored = pendingSteerOfText(row.pending_steer, tree);
  await changesOf(client, KEEP_KEYS, [
    ...[recording.ownerId ?? null, recording.transition.threadId],
    ...[tree.tenantId, tree.rootExecutionId],
  ]);
  await written(client, tree, { ...recording.steer });
  // the thread's lock before its last row is read: the row a steer keeps is the status as it is
  await lockThread(client, recording.transition);
  const last = await lastStatusOf(client, recording.transition);
  await appendStatus(client, steerStatusRowOf(last, recording.transition), at);
  return { superseded: stored?.claimKey === undefined ? stored : undefined };
}

/** `claimSteer` in the caller's transaction: read under the row's lock, written only by the first claim. */
export async function claimedSteer(
  client: Queryable,
  tree: ExecutionTree,
  steerId: string,
  claimKey: string,
): Promise<SteerClaim | undefined> {
  const row = await fenceOf(client, tree, LOCKED_FENCE);
  const claim = claimedSteerOf(
    pendingSteerOfText(row?.pending_steer ?? null, tree),
    steerId,
    claimKey,
  );
  if (claim?.isFirst === true) await written(client, tree, claim.steer);
  return claim;
}

/** `clearSteer` in the caller's transaction: the directive cleared only while it is still `steerId`. */
export async function clearedSteer(
  client: Queryable,
  tree: ExecutionTree,
  steerId: string,
): Promise<PendingSteer | undefined> {
  const row = await fenceOf(client, tree, LOCKED_FENCE);
  // an erased tree's row takes no write but markErased's (agbossjs/agboss#1604)
  if (row?.is_erased === true) throw erasedWriteOf(tree, "clearSteer");
  const stored = pendingSteerOfText(row?.pending_steer ?? null, tree);
  if (stored?.steerId !== steerId) return undefined;
  await written(client, tree, null);
  return stored;
}
