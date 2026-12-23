import {
  ExecutionRecordStatus,
  type QueuedRootExecution,
  type RootExecutionQueueCounts,
} from "@agboss/core";
import { z } from "zod";
import { Flag, Instant, Num, OptionalInstant, Whole } from "../rows.js";

/** The rows of `agboss_root_execution_queue` and the statements that read or insert one (agbossjs/agboss#1614). */

const RootRow = z.object({
  tenant_id: z.string(),
  execution_id: z.string(),
  thread_id: z.string(),
  owner_id: z.string().nullable(),
  workflow: z.string(),
  start_name: z.string(),
  status: z.enum(ExecutionRecordStatus),
  payload: z.string().nullable(),
  tenant_weight: Num,
  queued_at: Instant,
  instance_id: z.string().nullable(),
  claimed_at: OptionalInstant,
  ended_at: OptionalInstant,
  build_id: z.string().nullable(),
  snapshot_hash: z.string().nullable(),
  build_sequence: Whole.nullable(),
  idempotency_key_digest: z.string().nullable(),
  fingerprint: z.string().nullable(),
  idempotency_expires_at: OptionalInstant,
  schedule_slot_key: z.string().nullable(),
  target_build_id: z.string().nullable(),
  target_profile: z.string().nullable(),
  experiment_id: z.string().nullable(),
  variant_id: z.string().nullable(),
  is_shadow_dry_run: Flag.nullable(),
  erased: Flag,
  payload_codec: z.string().nullable(),
});

type Row = z.infer<typeof RootRow>;

/** A column's `NULL` as an absent field. */
const unnull = <T>(value: T | null): T | undefined => value ?? undefined;

/** The business key's expiry: absent without a key, `null` for a key that never expires. */
const expiryOf = (row: Row): Date | null | undefined =>
  row.idempotency_key_digest === null ? undefined : (row.idempotency_expires_at ?? null);

/** A row as the contract gives it back. */
export function rootOf(row: unknown): QueuedRootExecution {
  const r = RootRow.parse(row);
  return {
    tenantId: r.tenant_id,
    executionId: r.execution_id,
    threadId: r.thread_id,
    ownerId: unnull(r.owner_id),
    workflow: r.workflow,
    start: r.start_name,
    status: r.status,
    payload: r.payload,
    payloadCodec: unnull(r.payload_codec),
    tenantWeight: r.tenant_weight,
    queuedAt: r.queued_at,
    instanceId: unnull(r.instance_id),
    claimedAt: unnull(r.claimed_at),
    endedAt: unnull(r.ended_at),
    buildId: unnull(r.build_id),
    snapshotHash: unnull(r.snapshot_hash),
    buildSequence: unnull(r.build_sequence),
    idempotencyKeyDigest: unnull(r.idempotency_key_digest),
    fingerprint: unnull(r.fingerprint),
    idempotencyExpiresAt: expiryOf(r),
    scheduleSlotKey: unnull(r.schedule_slot_key),
    targetBuildId: unnull(r.target_build_id),
    targetProfile: unnull(r.target_profile),
    experimentId: unnull(r.experiment_id),
    variantId: unnull(r.variant_id),
    isShadowDryRun: unnull(r.is_shadow_dry_run),
    erased: r.erased ? true : undefined,
  };
}

/** The shadow flag as its column: none when the root has none. */
const shadowColumnOf = (flag: boolean | undefined): number | null =>
  flag === undefined ? null : flag ? 1 : 0;

type Value = string | number | null;

/** The columns an insert writes, in the order of `INSERT`. */
export const valuesOf = (root: QueuedRootExecution): readonly Value[] => [
  ...[root.tenantId, root.executionId, root.threadId, root.ownerId ?? null],
  ...[root.workflow, root.start, root.payload, root.tenantWeight, root.queuedAt.getTime()],
  ...buildValues(root),
  ...keyValues(root),
  ...pinValues(root),
  root.payloadCodec ?? null,
];

/** The build that queued the root. */
const buildValues = (root: QueuedRootExecution): readonly Value[] => [
  root.buildId ?? null,
  root.snapshotHash ?? null,
  root.buildSequence ?? null,
];

/** The business key, its fingerprint and its expiry. */
const keyValues = (root: QueuedRootExecution): readonly Value[] => [
  root.idempotencyKeyDigest ?? null,
  root.fingerprint ?? null,
  root.idempotencyExpiresAt?.getTime() ?? null,
];

/** The schedule slot, and the build and experiment a root is pinned to. */
const pinValues = (root: QueuedRootExecution): readonly Value[] => [
  ...[root.scheduleSlotKey ?? null, root.targetBuildId ?? null, root.targetProfile ?? null],
  ...[root.experimentId ?? null, root.variantId ?? null, shadowColumnOf(root.isShadowDryRun)],
];

/** The insert of a `Queued` row: its columns are `valuesOf`'s, the status a constant. */
export const INSERT = `INSERT INTO agboss_root_execution_queue (tenant_id, execution_id, thread_id, owner_id,
    workflow, start_name, status, payload, tenant_weight, queued_at, build_id, snapshot_hash, build_sequence,
    idempotency_key_digest, fingerprint, idempotency_expires_at, schedule_slot_key, target_build_id, target_profile,
    experiment_id, variant_id, is_shadow_dry_run, payload_codec)
  VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** A root's row by its key. */
export const BY_KEY =
  "SELECT * FROM agboss_root_execution_queue WHERE tenant_id = ? AND execution_id = ?";

/** The queue's depth (agbossjs/agboss#1614): one aggregate over the claims index's `status` prefix, a moment of the queue, never a lock. */
export const DEPTH = `SELECT COUNT(CASE WHEN status = 'queued' THEN 1 END) AS queued,
    COUNT(CASE WHEN status = 'running' THEN 1 END) AS running,
    MIN(CASE WHEN status = 'queued' THEN queued_at END) AS oldest
  FROM agboss_root_execution_queue WHERE status IN ('queued', 'running')`;

const DepthRow = z.object({ queued: Num, running: Num, oldest: OptionalInstant });

/** What the depth query answered, as the contract's counts. */
export function countsOf(row: unknown): RootExecutionQueueCounts {
  const { queued, running, oldest } = DepthRow.parse(row);
  return { queued, running, oldestQueuedAt: oldest ?? undefined };
}
