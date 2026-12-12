import { DEFAULT_TENANT_ID } from "@agboss/core/stores";
import type { ListFilter } from "./checkpoint-keys.js";

/**
 * The statements of `MySqlCheckpointSaver` (agbossjs/agboss#1471, decision 61; agbossjs/mysql#2): `agboss_checkpoints`
 * (one row per checkpoint of a thread and namespace, the parent's id kept) and `agboss_checkpoint_writes` (a task's
 * pending writes of one checkpoint), the values as `this.serde` dumps them with their type, inline as `LONGBLOB`. A
 * thread id and a namespace are `TEXT` with no bound: each is found by its STORED SHA-256 and compared too, so a
 * lookup is one walk of the primary key. The statements are constants of their own, so each clause a guarantee rests
 * on is a mutant a test has to kill.
 */

/** A thread or a namespace is found by its hash, the text compared too (`value` is bound twice). */
const THREAD = "thread_hash = UNHEX(SHA2(?, 256)) AND thread_id = ?";
const NAMESPACE = "ns_hash = UNHEX(SHA2(?, 256)) AND checkpoint_ns = ?";

/** The values of `THREAD AND NAMESPACE`'s four placeholders. */
export const placeOf = (threadId: string, namespace: string): readonly string[] => [
  threadId,
  threadId,
  namespace,
  namespace,
];

/** What a checkpoint is read with: its place and the tree it belongs to (not `step`, which only orders). */
const CHECKPOINT_COLUMNS = `tenant_id, root_execution_id, thread_id, checkpoint_ns, checkpoint_id,
  parent_checkpoint_id, checkpoint_type, checkpoint, metadata_type, metadata`;

/** One tenant's checkpoints of a thread and namespace: two tenants may use one thread id and never see each other's. */
const PLACE = `tenant_id = ? AND ${THREAD} AND ${NAMESPACE}`;

/** The values of `PLACE`'s placeholders. */
export const placeValuesOf = (
  tenantId: string,
  threadId: string,
  namespace: string,
): readonly string[] => [tenantId, ...placeOf(threadId, namespace)];

export const GET_BY_ID = `SELECT ${CHECKPOINT_COLUMNS} FROM agboss_checkpoints WHERE ${PLACE} AND checkpoint_id = ?`;
export const GET_LATEST = `SELECT ${CHECKPOINT_COLUMNS} FROM agboss_checkpoints WHERE ${PLACE}
  ORDER BY checkpoint_id DESC LIMIT 1`;

/**
 * The checkpoint of a thread and namespace newest by LangGraph's step, then by the greatest id by code point (the
 * columns compare as `utf8mb4_0900_bin`): one walk of `agboss_checkpoints_latest_by_step`, no sort. The step is in the
 * row `put` writes, so the answer is never stale or half-written.
 */
export const GET_LATEST_BY_STEP = `SELECT ${CHECKPOINT_COLUMNS} FROM agboss_checkpoints WHERE ${PLACE}
  ORDER BY step DESC, checkpoint_id DESC LIMIT 1`;

/** A task's pending writes of one checkpoint, in LangGraph's own order (task, then index). */
export const WRITES_OF = `SELECT task_id, channel, value_type, value FROM agboss_checkpoint_writes
  WHERE ${PLACE} AND checkpoint_id = ? ORDER BY task_id, idx`;

/**
 * One checkpoint written or written again under its id (of one tenant: it is part of the key): its bytes, parent and
 * step replace the stored ones, its tenant and tree never — a checkpoint of another tree stored under the id is left
 * as it is, which the saver then finds (the row it holds locked is read back) and refuses. It runs in the
 * transaction that read the tree's `erased_at`.
 */
const sameTree = (table: string): string =>
  `${table}.root_execution_id = incoming.root_execution_id`;
const keepOtherTree =
  (table: string) =>
  (column: string): string =>
    `${column} = IF(${sameTree(table)}, incoming.${column}, ${table}.${column})`;
export const PUT_CHECKPOINT = `INSERT INTO agboss_checkpoints (tenant_id, root_execution_id, thread_id,
    checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint_type, checkpoint, metadata_type, metadata, step)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
  ON DUPLICATE KEY UPDATE ${[
    "parent_checkpoint_id",
    "checkpoint_type",
    "checkpoint",
    "metadata_type",
    "metadata",
    "step",
  ]
    .map(keepOtherTree("agboss_checkpoints"))
    .join(", ")}`;

/** The tree a checkpoint row of the key belongs to, read after `PUT_CHECKPOINT` in its transaction (the row is ours). */
export const CHECKPOINT_TREE = `SELECT root_execution_id FROM agboss_checkpoints WHERE ${PLACE} AND checkpoint_id = ?`;

const WRITE_COLUMNS = `tenant_id, root_execution_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel,
    value_type, value`;
const WRITE_KEY = `${PLACE} AND checkpoint_id = ? AND task_id = ? AND idx = ?`;

/** A write's row, read without a lock: a regular write already there is left alone (a replay waits for nobody). */
export const WRITE_EXISTS = `SELECT 1 AS found FROM agboss_checkpoint_writes WHERE ${WRITE_KEY}`;

/**
 * A regular write is kept as first written, and nothing is locked on a row it leaves alone: a task written again
 * (a replay) never waits for the rows another holds (agbossjs/agboss#1321, #149). The saver reads the row first
 * (`WRITE_EXISTS`, a plain read) and inserts only when it is absent: a plain `INSERT` on a present key would take a
 * shared lock on it. Two writers that race to insert one row end in `ER_DUP_ENTRY`, which the saver reads as "kept as
 * first written". A constant of its own, so the mutation shard drops it.
 */
export const PUT_REGULAR_WRITE = `INSERT INTO agboss_checkpoint_writes (${WRITE_COLUMNS})
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * A special write (an error, an interrupt, a resume) replaces its own row — the one the task's earlier write left at
 * the same fixed index, locked by this statement — and never a row of another tree. A constant of its own, so the
 * mutation shard drops it.
 */
export const PUT_SPECIAL_WRITE = `INSERT INTO agboss_checkpoint_writes (${WRITE_COLUMNS})
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
  ON DUPLICATE KEY UPDATE ${["channel", "value_type", "value"].map(keepOtherTree("agboss_checkpoint_writes")).join(", ")}`;

/** The tree a pending write's row belongs to, read after `PUT_SPECIAL_WRITE` in its transaction (the row is ours). */
export const WRITE_TREE = `SELECT root_execution_id FROM agboss_checkpoint_writes WHERE ${WRITE_KEY}`;

/** The values of a write's key, in `WRITE_KEY`'s order. */
export const writeKeyOf = (
  tenantId: string,
  threadId: string,
  namespace: string,
  checkpointId: string,
  taskId: string,
  index: number,
): readonly (string | number)[] => [
  ...placeValuesOf(tenantId, threadId, namespace),
  checkpointId,
  taskId,
  index,
];

/**
 * The tree's checkpoints and writes, deleted by the root alone or by the thread of that id, in one tenant — the one
 * given, else the one the root was claimed for, else the default one — never by a range or a prefix of thread ids
 * (agbossjs/agboss#1321d): no id can reach another tree's or another tenant's rows.
 */
const DELETE_TENANT = `tenant_id = COALESCE(?,
    (SELECT tenant_id FROM agboss_execution_ids WHERE execution_id = ?), '${DEFAULT_TENANT_ID}')`;
const OF_TREE = `(root_execution_id = ? OR (thread_hash = UNHEX(SHA2(?, 256)) AND thread_id = ?))`;
export const DELETE_WRITES = `DELETE FROM agboss_checkpoint_writes WHERE ${DELETE_TENANT} AND ${OF_TREE}`;
export const DELETE_CHECKPOINTS = `DELETE FROM agboss_checkpoints WHERE ${DELETE_TENANT} AND ${OF_TREE}`;

/** The values of a delete: the tenant given (or none), then the root four times over (see above). */
export const deleteValuesOf = (
  rootExecutionId: string,
  tenantId: string | undefined,
): readonly (string | null)[] => [
  tenantId ?? null,
  ...Array.from({ length: 4 }, () => rootExecutionId),
];

/** The statement of `list(config, { before })`: always one tenant's rows, then the filters given. */
export function listQueryOf(
  tenantId: string,
  filter: ListFilter,
): { readonly sql: string; readonly values: string[] } {
  const parts: readonly (readonly [string, readonly string[]] | undefined)[] = [
    filter.threadId === undefined ? undefined : [THREAD, [filter.threadId, filter.threadId]],
    filter.namespace === undefined ? undefined : [NAMESPACE, [filter.namespace, filter.namespace]],
    filter.checkpointId === undefined ? undefined : ["checkpoint_id = ?", [filter.checkpointId]],
    filter.before === undefined ? undefined : ["checkpoint_id < ?", [filter.before]],
  ];
  const used = parts.flatMap((part) => (part === undefined ? [] : [part]));
  const where = ["tenant_id = ?", ...used.map(([sql]) => sql)];
  return {
    sql: `SELECT ${CHECKPOINT_COLUMNS} FROM agboss_checkpoints WHERE ${where.join(" AND ")} ORDER BY checkpoint_id DESC`,
    values: [tenantId, ...used.flatMap(([, values]) => values)],
  };
}
