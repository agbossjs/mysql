import { ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import { routeSignatureOf, startedMillisecondsOf } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, rowsOf, type Parameters, type Queryable } from "../../connection/query.js";
import { jsonOf } from "../rows.js";

/**
 * The statements of `MySqlExecutionHistoryRepository` (agbossjs/agboss#1030, #865). MySQL cannot
 * edit a JSON text in one statement without reordering it, so the writes that change a stored row
 * (a finishing save, a feedback entry, an anomaly mark, a compaction) lock the row (`FOR UPDATE`,
 * or `SKIP LOCKED` for a compaction's candidates), compute the new record in the process, and write
 * it back in the transaction that read it, at `READ COMMITTED`: a feedback entry is never lost to a
 * save or a compaction, in either order of each race, because each reads the row as the other left
 * it after waiting for its lock.
 */

/** The row lock every read-modify-write of one row takes. */
export const WRITE_LOCK = "FOR UPDATE";

/** The lock of a compaction's candidates: a row another transaction holds is left for the next look. */
export const SKIP_LOCKED = "SKIP LOCKED";

/**
 * The seed of a save: a row not there yet is written as given; a row there is locked exclusively
 * and left as it is (`INSERT … ON DUPLICATE KEY UPDATE` takes the exclusive lock whether it inserts
 * or finds the row — never an `INSERT IGNORE` and a `FOR UPDATE`, whose shared locks deadlock).
 */
export const SEED = `INSERT INTO agboss_execution_history
    (tenant_id, execution_id, thread_id, started_at, ended_at, workflow, route, status,
     feedback_count, anomaly_count, payload_compacted, record, actor_ids)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
  ON DUPLICATE KEY UPDATE tenant_id = incoming.tenant_id`;

/** The row of an execution, locked: what every read-modify-write starts from. */
export const LOCKED_RECORD = `SELECT record FROM agboss_execution_history
  WHERE tenant_id = ? AND execution_id = ? ${WRITE_LOCK}`;

/**
 * The save of an existing row: the record as merged, the columns that mirror it — but never
 * `started_at` (the keyset position of a row never moves) nor the counts of feedback and anomalies.
 */
export const WRITE_SAVED = `UPDATE agboss_execution_history SET
    thread_id = ?, ended_at = ?, workflow = ?, route = ?, status = ?, payload_compacted = ?, record = ?,
    actor_ids = ?
  WHERE tenant_id = ? AND execution_id = ?`;

/** A feedback entry written: the record and the count that mirrors its list. */
export const WRITE_FEEDBACK = `UPDATE agboss_execution_history SET record = ?, feedback_count = ?
  WHERE tenant_id = ? AND execution_id = ?`;

/** An anomaly mark written: the record and the count that mirrors its list. */
export const WRITE_ANOMALY = `UPDATE agboss_execution_history SET record = ?, anomaly_count = ?
  WHERE tenant_id = ? AND execution_id = ?`;

/**
 * The next batch of rows a compaction may strip: ended before the cutoff, no feedback, no anomaly,
 * not compacted — locked, skipping a row another transaction holds (a feedback appended meanwhile
 * makes it not compactable; it is seen on the next look). The conditions are read from the locked
 * row, so what is rewritten is what was checked. `statuses` is the list of the ended statuses.
 */
export const compactableOf = (statuses: number): string => `SELECT tenant_id, execution_id, record
  FROM agboss_execution_history
  WHERE ended_at IS NOT NULL AND ended_at < ? AND status IN (${Array.from({ length: statuses }, () => "?").join(", ")})
    AND payload_compacted = 0 AND feedback_count = 0 AND anomaly_count = 0
  ORDER BY ended_at, tenant_id, execution_id LIMIT ?
  ${WRITE_LOCK} ${SKIP_LOCKED}`;

/** One compacted row written back, with the actor ids the compacted record names. */
export const WRITE_COMPACTED = `UPDATE agboss_execution_history SET record = ?, actor_ids = ?, payload_compacted = 1
  WHERE tenant_id = ? AND execution_id = ?`;

/** The header row of an execution still running, removed. */
export const DELETE_RUNNING = `DELETE FROM agboss_execution_history
  WHERE tenant_id = ? AND execution_id = ? AND status = '${ExecutionHistoryStatus.Running}'`;

/** What the sweep removes: the rows that ended before the cutoff (a running row has no end). */
const EXPIRED = "ended_at IS NOT NULL AND ended_at < ?";

/** How many candidates one read of the sweep names. */
const EXPIRED_PAGE = 200;

/** At most `?` candidates, the oldest end first: read without a lock. */
const EXPIRED_KEYS = `SELECT tenant_id, execution_id FROM agboss_execution_history WHERE ${EXPIRED}
  ORDER BY ended_at, tenant_id, execution_id LIMIT ?`;

/**
 * One candidate removed by its whole primary key while it is still expired (a save may have moved its end
 * meanwhile): a locking range on `ended_at` locks the row past its end — the oldest record not expired — and a
 * range that is most of the table is a scan of it, so the sweep waited for a live record another session held
 * (agbossjs/mysql#4).
 */
const DELETE_EXPIRED = `DELETE FROM agboss_execution_history WHERE tenant_id = ? AND execution_id = ? AND ${EXPIRED}`;

const KeyRow = z.object({ tenant_id: z.string(), execution_id: z.string() });

/**
 * Removes the rows that ended before `cutoff`, in the caller's transaction, a page of candidates at a time;
 * how many went. A candidate removed is gone from the next read, and one the re-check keeps no longer
 * matches it: a short page is the last.
 */
export async function removedExpired(client: Queryable, cutoff: number): Promise<number> {
  let removed = 0;
  for (;;) {
    const page = await rowsOf(client, EXPIRED_KEYS, [cutoff, EXPIRED_PAGE]);
    for (const row of page) {
      const key = KeyRow.parse(row);
      removed += await changesOf(client, DELETE_EXPIRED, [key.tenant_id, key.execution_id, cutoff]);
    }
    if (page.length < EXPIRED_PAGE) return removed;
  }
}

/**
 * The seed's parameters, in the order of `SEED`: the record as it is, its start in milliseconds (a
 * start that is no instant is a `RangeError` here, before any statement), the route signature of its
 * path, the lengths of the lists the counts mirror, and the actor ids the record names (as the write guard left it).
 */
export const seedParametersOf = (
  record: ExecutionHistoryRecord,
  ids: readonly string[],
): Parameters => [
  record.tenantId,
  record.executionId,
  record.threadId,
  startedMillisecondsOf(record.startedAt),
  record.endedAt === undefined ? null : new Date(record.endedAt).getTime(),
  record.workflow.name,
  routeSignatureOf(record.path),
  record.status,
  record.feedback.length,
  record.anomalies.length,
  record.payloadCompacted === true ? 1 : 0,
  jsonOf(record),
  jsonOf(ids),
];
