import type { PinnedRun } from "@agboss/core";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { LOCK_THREAD_ROW } from "./record-writes.js";
import { oldestStartOf, trimmedStatus } from "./status-trim.js";

/**
 * The sliding window of an active thread (agbossjs/agboss#1661, `pruneThreadTurns`): a thread that never goes idle is never
 * reached by the idle sweep, so its ended records are pruned where they are written. What hangs on a pruned record goes with
 * it (#1689): the pause answers of its run, and the thread's status history from before the oldest record kept.
 */

/** The statuses of a record that ended: only these are ever removed; a `running`, `paused` or `queued` one is left. */
const ENDED = ["answered", "failed", "cancelled", "stopped", "guarded"] as const;
const ENDED_MARKS = ENDED.map(() => "?").join(", ");

const Position = z.object({ seq: z.number().int() });
const Covered = z.object({ n: z.number().int() });
const Due = z.object({ id: z.string(), run_id: z.string().nullable() });
const AnswerKey = z.object({ root_execution_id: z.string(), step_key: z.string() });

/** The position of the record `keepLatest` places from the newest: it and every one before it are older than the window. */
const OLDER_THAN_NEWEST = `SELECT seq FROM agboss_execution_records WHERE tenant_id = ? AND thread_id = ?
  ORDER BY seq DESC LIMIT 1 OFFSET ?`;

/** The newest position a compaction's summaries cover, 0 when it summarised none. */
const COVERED_BY = `SELECT COALESCE(MAX(to_seq), 0) AS n FROM agboss_execution_summaries
  WHERE tenant_id = ? AND thread_id = ? AND memory = ?`;

/** The ended records at or below `limit`, oldest first: what a prune may remove. */
const DUE = `SELECT id, run_id FROM agboss_execution_records WHERE tenant_id = ? AND thread_id = ? AND seq <= ?
  AND status IN (${ENDED_MARKS}) ORDER BY seq`;

/** A record by its primary key, still ended (one that moved since is left). */
const DELETE_RECORD = `DELETE FROM agboss_execution_records WHERE id = ? AND tenant_id = ? AND thread_id = ?
  AND status IN (${ENDED_MARKS})`;

const RUN_STAYS =
  "SELECT 1 AS one FROM agboss_execution_records WHERE tenant_id = ? AND run_id = ? LIMIT 1";
const ANSWERS_OF =
  "SELECT root_execution_id, step_key FROM agboss_pause_answers WHERE tenant_id = ? AND root_execution_id = ?";
const DELETE_ANSWER =
  "DELETE FROM agboss_pause_answers WHERE tenant_id = ? AND root_execution_id = ? AND step_key = ?";

interface Window {
  readonly tenantId: string;
  readonly threadId: string;
}

/** The position at or below which a record is older than the newest `keepLatest`; 0 when there are not so many. */
async function olderThanNewest(
  database: Queryable,
  thread: Window,
  keepLatest: number,
): Promise<number> {
  const row = await firstRowOf(database, OLDER_THAN_NEWEST, [
    thread.tenantId,
    thread.threadId,
    keepLatest,
  ]);
  return row === undefined ? 0 : Position.parse(row).seq;
}

/** The position below which a record is prunable: older than the window, and summarised by every compaction named. */
async function limitOf(
  database: Queryable,
  thread: Window,
  keepLatest: number,
  compactions: readonly string[],
): Promise<number> {
  let limit = await olderThanNewest(database, thread, keepLatest);
  for (const memory of compactions) {
    const covered = await firstRowOf(database, COVERED_BY, [
      thread.tenantId,
      thread.threadId,
      memory,
    ]);
    limit = Math.min(limit, Covered.parse(covered).n);
  }
  return limit;
}

/**
 * Removes the record if it is still ended and, with it, the pause answers of its run unless another record of that run
 * stays: one transaction under the thread's row (the lock every writer of the thread's records and the idle sweep take
 * first), so an answer never outlives its record nor goes while the record stays. How many records went, 0 or 1.
 */
async function removed(
  pool: MySqlPool,
  thread: Window,
  due: { readonly id: string; readonly runId: string | null },
): Promise<number> {
  return pool.inTransaction(async (client) => {
    await firstRowOf(client, LOCK_THREAD_ROW, [thread.tenantId, thread.threadId]);
    const count = await changesOf(client, DELETE_RECORD, [
      ...[due.id, thread.tenantId, thread.threadId],
      ...ENDED,
    ]);
    if (due.runId === null) return count;
    // while a record of the run stays (this one moved, or another of the run) its answers stay too
    if ((await firstRowOf(client, RUN_STAYS, [thread.tenantId, due.runId])) !== undefined)
      return count;
    for (const row of await rowsOf(client, ANSWERS_OF, [thread.tenantId, due.runId])) {
      const key = AnswerKey.parse(row);
      await changesOf(client, DELETE_ANSWER, [
        thread.tenantId,
        key.root_execution_id,
        key.step_key,
      ]);
    }
    return count;
  });
}

/** The status history, cut to what the records kept reach back to (a transaction of its own). */
function trimmedHistory(pool: MySqlPool, thread: Window): Promise<number> {
  return pool.inTransaction(async (client) => {
    const since = await oldestStartOf(client, thread);
    return since === undefined ? 0 : trimmedStatus(client, thread, since);
  });
}

/**
 * Removes the ended records older than the newest `keepLatest` of an active thread, never one that is `running`, `paused`
 * or `queued`, one a named compaction has not summarised yet, or one of a run `isPinned` answers `true` for (asked before
 * the removal). The number removed.
 */
export async function pruneThreadRecords(
  pool: MySqlPool,
  tenantId: string,
  threadId: string,
  keepLatest: number,
  compactions: readonly string[] = [],
  isPinned?: PinnedRun,
): Promise<number> {
  if (!Number.isInteger(keepLatest) || keepLatest < 1)
    throw new RangeError("keepLatest is a whole number from 1");
  const thread = { tenantId, threadId };
  const limit = await limitOf(pool, thread, keepLatest, compactions);
  const due = (await rowsOf(pool, DUE, [tenantId, threadId, limit, ...ENDED])).map((row) =>
    Due.parse(row),
  );
  let total = 0;
  for (const { id, run_id: runId } of due) {
    // a record something else still reads its outcome from (an A2A task not settled) is kept
    if (runId !== null && (await isPinned?.({ tenantId, rootExecutionId: runId })) === true)
      continue;
    total += await removed(pool, thread, { id, runId });
  }
  await trimmedHistory(pool, thread);
  return total;
}
