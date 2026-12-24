import type { NewTurn, Turn } from "@agboss/core";
import type { MySqlPool } from "../../connection/pool.js";
import { firstRowOf } from "../../connection/query.js";
import { recordByRunIdOf } from "./record-reads.js";
import { insertedRecord, LOCK_THREAD_ROW, storedOf, type RecordWrite } from "./record-writes.js";

/**
 * `appendIfRunAbsent` (agbossjs/agboss#1614, ADR-0045): a run's record written once, whoever of the ingress that queued
 * the root and the worker that claimed it comes first. The check and the insert are one transaction under the thread's
 * row, the lock every writer of a thread's records takes first (an `INSERT … SELECT` over a non-unique key would let two
 * writers both find the run absent, and a unique key over rows written before it is a stop-the-world step): of two
 * writers the second waits for the first's commit, and its read — a fresh snapshot at `READ COMMITTED` — finds the record.
 * The run of one record is always queued into one thread; a run named by records of two threads is not serialised.
 */
export function appendRecordOnce(
  pool: MySqlPool,
  record: NewTurn,
  write: RecordWrite,
): Promise<{ readonly turn: Turn; readonly isNew: boolean }> {
  return pool.inTransaction(async (client) => {
    await firstRowOf(client, LOCK_THREAD_ROW, [record.tenantId, record.threadId]);
    const found =
      record.runId === null
        ? undefined
        : await recordByRunIdOf(client, record.tenantId, record.runId);
    if (found !== undefined) return { turn: found, isNew: false };
    const stored = storedOf(record, write.now);
    await insertedRecord(client, stored, write);
    return { turn: stored, isNew: true };
  });
}
