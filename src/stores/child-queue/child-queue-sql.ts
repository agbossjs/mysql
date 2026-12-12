import {
  ChildPlacement,
  ExecutionRecordStatus,
  type ChildClaimEligibility,
  type QueuedChildExecution,
} from "@agboss/core";
import { z } from "zod";
import { Num, OptionalInstant, Instant, Whole } from "../rows.js";

/** The rows and statements of `MySqlChildExecutionQueueRepository` (agbossjs/mysql#2). */

const QueueRow = z.object({
  tenant_id: z.string(),
  execution_id: z.string(),
  root_execution_id: z.string(),
  parent_execution_id: z.string(),
  root_workflow: z.string(),
  workflow: z.string(),
  depth: Whole,
  status: z.enum(ExecutionRecordStatus),
  run: z.string(),
  queued_at: Instant,
  instance_id: z.string().nullable(),
  claimed_at: OptionalInstant,
  ended_at: OptionalInstant,
  failure: z.string().nullable(),
  placement: z.enum(ChildPlacement).nullable(),
  exclude_instance_id: z.string().nullable(),
  build_id: z.string().nullable(),
  snapshot_hash: z.string().nullable(),
  build_sequence: Whole.nullable(),
  entry_key: z.string().nullable(),
});

/** The build a queued child belongs to (agbossjs/agboss#1465): the four columns, absent when NULL. */
const buildOf = (
  r: z.infer<typeof QueueRow>,
): Pick<QueuedChildExecution, "buildId" | "snapshotHash" | "buildSequence" | "entryKey"> => ({
  buildId: r.build_id ?? undefined,
  snapshotHash: r.snapshot_hash ?? undefined,
  buildSequence: r.build_sequence ?? undefined,
  entryKey: r.entry_key ?? undefined,
});

/** A row as the contract gives it back. */
export function childOf(row: unknown): QueuedChildExecution {
  const r = QueueRow.parse(row);
  return {
    tenantId: r.tenant_id,
    executionId: r.execution_id,
    rootExecutionId: r.root_execution_id,
    parentExecutionId: r.parent_execution_id,
    rootWorkflow: r.root_workflow,
    workflow: r.workflow,
    depth: r.depth,
    status: r.status,
    run: r.run,
    queuedAt: r.queued_at,
    instanceId: r.instance_id ?? undefined,
    claimedAt: r.claimed_at ?? undefined,
    endedAt: r.ended_at ?? undefined,
    failure: r.failure ?? undefined,
    placement: r.placement ?? undefined,
    excludeInstanceId: r.exclude_instance_id ?? undefined,
    ...buildOf(r),
  };
}

/**
 * The claim's row lock, and its pass over a row another claimer holds locked (never waited for). Constants of their
 * own, so the mutation shard drops each (agbossjs/agboss#1302).
 */
const SKIP_LOCKED = "SKIP LOCKED";
export const ROW_LOCK = `FOR UPDATE ${SKIP_LOCKED}`;

/**
 * What a general claim skips (#1286): an `IsolatedWorker` row (its own process claims it) and a row this instance
 * queued itself for `OtherWorker` (one value: the claiming instance). A constant of its own, so the mutation shard
 * drops it.
 */
const GENERAL = `AND (placement IS NULL OR placement <> 'isolated-worker')
      AND (exclude_instance_id IS NULL OR exclude_instance_id <> ?)`;

/** The row of a claim by its key: what the choice found, locked. */
export const CHOSEN = "WHERE tenant_id = ? AND execution_id = ?";

/**
 * The choice of the general claim: the first queued child — the deepest, then the longest waiting — locked with
 * `FOR UPDATE SKIP LOCKED` (a row another instance is claiming is passed over, never waited for), in the claim's
 * transaction, which then marks exactly the child it chose (`MARK_CLAIMED` on its key) and reads it back. Values: the
 * claiming instance, then the eligibility's.
 */
export const choiceOf = (eligible: string): string => `SELECT tenant_id, execution_id
  FROM agboss_child_execution_queue WHERE status = 'queued' ${GENERAL} ${eligible}
  ORDER BY depth DESC, queued_at LIMIT 1 ${ROW_LOCK}`;

/** The mark of a claim of the chosen row: running, for this instance (values: instance, time). */
export const MARK_CLAIMED = `UPDATE agboss_child_execution_queue SET status = 'running', instance_id = ?, claimed_at = ?`;

/** A child's row by its key. */
export const BY_KEY = `SELECT * FROM agboss_child_execution_queue ${CHOSEN}`;

/**
 * What a claim by a build may take (agbossjs/agboss#1465, ADR-0043), one clause of the claim's own statement so the
 * choice and the mark are one atomic step: a row naming no snapshot is as before; a row that names one is taken only
 * when its rank is at most the claimer's and its `(snapshot_hash, entry_key)` is among the pairs the claimer proved
 * compatible; a NULL rank or entry never passes (fail closed). No pair at all: only a row naming no snapshot. No
 * eligibility (an instance with no build): no clause.
 */
export function eligibleOf(eligibility: ChildClaimEligibility | undefined): {
  readonly sql: string;
  readonly parameters: readonly unknown[];
} {
  if (eligibility === undefined) return { sql: "", parameters: [] };
  const pairs = eligibility.entries.map(() => "(snapshot_hash = ? AND entry_key = ?)");
  const listed = pairs.length === 0 ? "1 = 0" : pairs.join(" OR ");
  return {
    sql: `AND (snapshot_hash IS NULL OR (build_sequence IS NOT NULL AND entry_key IS NOT NULL
      AND build_sequence <= ? AND (${listed})))`,
    parameters: [
      eligibility.buildSequence,
      ...eligibility.entries.flatMap((entry) => [entry.snapshotHash, entry.entryKey]),
    ],
  };
}

/**
 * The queue's depth (agbossjs/agboss#485): one aggregate over the claims index's `status` prefix — the queued and
 * running rows only, at `READ COMMITTED` (a moment of the queue, never a lock).
 */
export const DEPTH = `SELECT COUNT(CASE WHEN status = 'queued' THEN 1 END) AS queued,
    COUNT(CASE WHEN status = 'running' THEN 1 END) AS running,
    MIN(CASE WHEN status = 'queued' THEN queued_at END) AS oldest
  FROM agboss_child_execution_queue WHERE status IN ('queued', 'running')`;

export const DepthRow = z.object({ queued: Num, running: Num, oldest: OptionalInstant });
