import type { QueuedChildExecution } from "@agboss/core";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { OptionalInstant } from "../rows.js";

/**
 * Queues a child, or queues it again (`saveIfAbsent`): a new row, a paused child (resumed), or a running claim whose
 * worker lost its lease (the caller names that claim's `claimedAt`). MySQL decides it from the row read `FOR UPDATE`
 * — the decision and the write are one transaction, so of two instances saving one child exactly one gets `true` —
 * and a row that is not there is inserted by a plain `INSERT`: of two inserts of one key the first wins and the
 * second's `ER_DUP_ENTRY` is its `false`.
 */

/** The row of the child, locked: what decides a requeue. */
export const LOCK_CHILD = `SELECT status, claimed_at FROM agboss_child_execution_queue
  WHERE tenant_id = ? AND execution_id = ? FOR UPDATE`;

const INSERT = `INSERT INTO agboss_child_execution_queue (tenant_id, execution_id, root_execution_id,
    parent_execution_id, root_workflow, workflow, depth, status, run, queued_at, placement, exclude_instance_id,
    build_id, snapshot_hash, build_sequence, entry_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * What a child queued again keeps of its last run: nothing (no claim, no end, no failure). A constant of its own, so
 * the mutation shard drops it (agbossjs/agboss#1302).
 */
const CLEARED = ", claimed_at = NULL, ended_at = NULL, failure = NULL";

const REQUEUE = `UPDATE agboss_child_execution_queue SET status = 'queued', run = ?, queued_at = ?,
    instance_id = NULL ${CLEARED}, placement = ?, exclude_instance_id = ?, build_id = ?, snapshot_hash = ?,
    build_sequence = ?, entry_key = ?
  WHERE tenant_id = ? AND execution_id = ?`;

const Locked = z.object({ status: z.string(), claimed_at: OptionalInstant });

const DUPLICATE_ENTRY = 1062;

/** The columns of the child's build, as a row binds them. */
const buildOf = (child: QueuedChildExecution): readonly unknown[] => [
  child.buildId ?? null,
  child.snapshotHash ?? null,
  child.buildSequence ?? null,
  child.entryKey ?? null,
];

/** Whether the stored row may be queued again: paused, or running under the claim the caller names. */
function mayRequeue(stored: z.infer<typeof Locked>, child: QueuedChildExecution): boolean {
  if (stored.status === "paused") return true;
  return (
    stored.status === "running" &&
    child.claimedAt !== undefined &&
    stored.claimed_at?.getTime() === child.claimedAt.getTime()
  );
}

/** Inserts the child; `false` when another transaction inserted its key first. */
async function insertChild(client: Queryable, child: QueuedChildExecution): Promise<boolean> {
  try {
    await changesOf(client, INSERT, [
      ...[child.tenantId, child.executionId, child.rootExecutionId, child.parentExecutionId],
      ...[child.rootWorkflow, child.workflow, child.depth, child.run, child.queuedAt.getTime()],
      ...[child.placement ?? null, child.excludeInstanceId ?? null, ...buildOf(child)],
    ]);
    return true;
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "errno") === DUPLICATE_ENTRY) return false;
    throw error;
  }
}

/** Saves the child in the caller's transaction (after the erasure fence was read); `true` when this call saved it. */
export async function saveChild(client: Queryable, child: QueuedChildExecution): Promise<boolean> {
  const found = await firstRowOf(client, LOCK_CHILD, [child.tenantId, child.executionId]);
  if (found === undefined) return insertChild(client, child);
  if (!mayRequeue(Locked.parse(found), child)) return false;
  const requeued = await changesOf(client, REQUEUE, [
    ...[
      child.run,
      child.queuedAt.getTime(),
      child.placement ?? null,
      child.excludeInstanceId ?? null,
    ],
    ...buildOf(child),
    ...[child.tenantId, child.executionId],
  ]);
  return requeued === 1;
}
