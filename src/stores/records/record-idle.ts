import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Instant } from "../rows.js";
import { forgottenStatus } from "../status-log.js";

/**
 * The sweep of idle threads (agbossjs/agboss#1303c) on MySQL: a thread whose memory's `ttl`
 * ran out since its last activity is emptied of its records, summaries, pause answers and
 * status history — never while a tree of it is live or paused. An owned thread stays as a tombstone
 * (`is_swept`): no other owner can take the id; the owner may restart on it. A thread with no owner
 * goes whole. Each thread is decided on its own, in one transaction, so one that came back to life
 * keeps its rows (the check is made again inside the removal, on the locked row).
 */

/** How many threads of one workflow one look removes, and how many one page reads: the rest go at the next look. */
const THREADS_PER_LOOK = 100;

/** How many threads one look reads at most, however many it keeps: a look is bounded. */
const SCANNED_PER_LOOK = 1000;

/** The statuses of a record whose execution may still move: its thread is never removed. */
const LIVE_STATUSES = ["running", "paused", "queued"];

export interface IdleThread {
  readonly tenantId: string;
  readonly threadId: string;
}

/** The ids of every run a thread's records name, asked once each. */
export type IsRunEnded = (tree: {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}) => Promise<boolean>;

const RunRow = z.object({ run_id: z.string() });

/** A thread of the scan: its key and the instant that ordered it. */
interface ScannedThread extends IdleThread {
  readonly lastActiveAt: Date;
}

const ScannedKey = z.object({ tenant_id: z.string(), id: z.string(), last_active_at: Instant });

/** `?, ?, …` for `count` values. */
const marksOf = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

/**
 * The keyset condition of the sweep's own order `(last_active_at, tenant_id, id)`: the threads after
 * the cursor. Spelled out by columns, so each branch is a range of the index
 * `agboss_threads_idle (workflow, is_swept, last_active_at, tenant_id, id)`.
 */
const AFTER_CURSOR = `(last_active_at > ? OR (last_active_at = ? AND (tenant_id > ?
  OR (tenant_id = ? AND id > ?))))`;

/** One page of the threads of a workflow idle past the cutoff, after the cursor, in the sweep's keyset order. */
async function idleThreadsOf(
  database: Queryable,
  look: {
    readonly workflow: string;
    readonly cutoff: Date;
    readonly after: ScannedThread | undefined;
  },
): Promise<readonly ScannedThread[]> {
  const { after } = look;
  const rows = await rowsOf(
    database,
    `SELECT tenant_id, id, last_active_at FROM agboss_threads
     WHERE workflow = ? AND NOT is_swept AND last_active_at < ?
       ${after === undefined ? "" : `AND ${AFTER_CURSOR}`}
     ORDER BY last_active_at, tenant_id, id LIMIT ?`,
    [
      ...[look.workflow, look.cutoff.getTime()],
      ...(after === undefined
        ? []
        : [after.lastActiveAt.getTime(), after.lastActiveAt.getTime(), after.tenantId]),
      ...(after === undefined ? [] : [after.tenantId, after.threadId]),
      THREADS_PER_LOOK,
    ],
  );
  return rows.map((row) => {
    const key = ScannedKey.parse(row);
    return { tenantId: key.tenant_id, threadId: key.id, lastActiveAt: key.last_active_at };
  });
}

async function runsOf(database: Queryable, thread: IdleThread): Promise<readonly string[]> {
  const rows = await rowsOf(
    database,
    `SELECT DISTINCT run_id FROM agboss_execution_records
     WHERE tenant_id = ? AND thread_id = ? AND run_id IS NOT NULL`,
    [thread.tenantId, thread.threadId],
  );
  return rows.map((row) => RunRow.parse(row).run_id);
}

/**
 * The rows the thread's removal deletes, each by its whole primary key (agbossjs/agboss#939): a `DELETE` locks
 * (and waits for) every row it scans, and by a prefix of a key or a list of runs the optimizer answers with a
 * scan of the table, or a range that locks the row past its end — another thread's row another session holds.
 * Which rows are the thread's is read without a lock: no record or summary of the thread is written while its row
 * is held (`LOCK_IDLE`: their writers lock it, or check it by their foreign key). An answer is not written under
 * the thread's row, but every run it names ended: one saved after the read stays, as one saved after a single
 * `DELETE` of the runs' answers did.
 */
const ANSWERS_OF = (
  runs: number,
): string => `SELECT root_execution_id, step_key FROM agboss_pause_answers
  WHERE tenant_id = ? AND root_execution_id IN (${marksOf(runs)})`;
const DELETE_ANSWER =
  "DELETE FROM agboss_pause_answers WHERE tenant_id = ? AND root_execution_id = ? AND step_key = ?";
const IDS_OF = (table: string): string =>
  `SELECT id FROM ${table} WHERE tenant_id = ? AND thread_id = ?`;
const DELETE_ONE = (table: string): string =>
  `DELETE FROM ${table} WHERE id = ? AND tenant_id = ? AND thread_id = ?`;

const AnswerKey = z.object({ root_execution_id: z.string(), step_key: z.string() });
const IdRow = z.object({ id: z.string() });

/** The pause answers of the thread's runs, one by one. */
async function deleteAnswersOf(
  client: Queryable,
  tenantId: string,
  runs: readonly string[],
): Promise<void> {
  if (runs.length === 0) return;
  for (const row of await rowsOf(client, ANSWERS_OF(runs.length), [tenantId, ...runs])) {
    const key = AnswerKey.parse(row);
    await changesOf(client, DELETE_ANSWER, [tenantId, key.root_execution_id, key.step_key]);
  }
}

/** The thread's rows in every table, children first, in the caller's transaction. */
async function deleteRowsOf(
  client: Queryable,
  thread: IdleThread,
  runs: readonly string[],
): Promise<void> {
  const { tenantId, threadId } = thread;
  await forgottenStatus(client, thread);
  await deleteAnswersOf(client, tenantId, runs);
  for (const table of ["agboss_execution_summaries", "agboss_execution_records"])
    for (const row of await rowsOf(client, IDS_OF(table), [tenantId, threadId]))
      await changesOf(client, DELETE_ONE(table), [IdRow.parse(row).id, tenantId, threadId]);
  // a thread with an owner stays as a tombstone; one with none goes whole
  const kept = await changesOf(
    client,
    `UPDATE agboss_threads SET is_swept = 1
     WHERE tenant_id = ? AND id = ? AND owner IS NOT NULL`,
    [tenantId, threadId],
  );
  if (kept === 0)
    await changesOf(client, "DELETE FROM agboss_threads WHERE tenant_id = ? AND id = ?", [
      tenantId,
      threadId,
    ]);
}

/**
 * The thread's row, locked, while it is still idle past the cutoff: every writer of the thread's
 * records takes this row first, so once it is held nothing is appended until the transaction ends.
 */
const LOCK_IDLE = `SELECT 1 AS one FROM agboss_threads WHERE tenant_id = ? AND id = ? AND workflow = ?
  AND NOT is_swept AND last_active_at < ? FOR UPDATE`;

/** Whether the thread has a record of a live status, or a run beyond `runs` (read under the thread's lock). */
const IS_BUSY = (runs: number): string => `SELECT 1 AS one FROM DUAL WHERE EXISTS (
  SELECT 1 FROM agboss_execution_records WHERE tenant_id = ? AND thread_id = ?
    AND status IN (${marksOf(LIVE_STATUSES.length)}))
  OR EXISTS (SELECT 1 FROM agboss_execution_records WHERE tenant_id = ? AND thread_id = ?
    AND run_id IS NOT NULL${runs === 0 ? "" : ` AND run_id NOT IN (${marksOf(runs)})`})`;

/**
 * Removes the thread in one transaction — only if it is still idle past the cutoff, with no record
 * of a live status and no run beyond `runs` (read on the locked row: a record written since is
 * never lost).
 */
async function removeThread(
  pool: MySqlPool,
  thread: IdleThread,
  options: { readonly workflow: string; readonly cutoff: Date; readonly runs: readonly string[] },
): Promise<boolean> {
  return pool.inTransaction(async (client) => {
    const { tenantId, threadId } = thread;
    const still = await firstRowOf(client, LOCK_IDLE, [
      ...[tenantId, threadId, options.workflow, options.cutoff.getTime()],
    ]);
    if (still === undefined) return false;
    const busy = await firstRowOf(client, IS_BUSY(options.runs.length), [
      ...[tenantId, threadId, ...LIVE_STATUSES],
      ...[tenantId, threadId, ...options.runs],
    ]);
    if (busy !== undefined) return false;
    await deleteRowsOf(client, thread, options.runs);
    return true;
  });
}

/** Whether every run of the thread ended: asked once each; a live or unknown one keeps the thread. */
async function isThreadEnded(
  runs: readonly string[],
  tenantId: string,
  isEnded: IsRunEnded,
): Promise<boolean> {
  for (const runId of runs)
    if (!(await isEnded({ tenantId, rootExecutionId: runId }))) return false;
  return true;
}

/** The sweep's cursors, one per workflow: kept by the store that owns the sweep, for as long as it lives. */
export const newIdleCursors = (): Map<string, ScannedThread | undefined> => new Map();

/** One look at one workflow: pages from its cursor until it removed enough or read enough. */
async function lookAt(
  pool: MySqlPool,
  look: { readonly workflow: string; readonly cutoff: Date; readonly isEnded: IsRunEnded },
  cursors: Map<string, ScannedThread | undefined>,
): Promise<number> {
  const { workflow, cutoff, isEnded } = look;
  let removed = 0;
  let scanned = 0;
  let after = cursors.get(workflow);
  while (removed < THREADS_PER_LOOK && scanned < SCANNED_PER_LOOK) {
    const page = await idleThreadsOf(pool, { workflow, cutoff, after });
    for (const thread of page) {
      const runs = await runsOf(pool, thread);
      if (!(await isThreadEnded(runs, thread.tenantId, isEnded))) continue;
      if (await removeThread(pool, thread, { workflow, cutoff, runs })) removed += 1;
    }
    scanned += page.length;
    if (page.length < THREADS_PER_LOOK) {
      cursors.delete(workflow);
      return removed;
    }
    // a full page is never empty: the thread it ended with is where the next page starts
    after = page.at(-1);
    cursors.set(workflow, after);
  }
  return removed;
}

/** The sweep of `@Memory({ ttl })`: how many threads went. */
export async function deleteIdleThreads(
  pool: MySqlPool,
  cutoffs: ReadonlyMap<string, Date>,
  isEnded: IsRunEnded,
  cursors: Map<string, ScannedThread | undefined>,
): Promise<number> {
  let removed = 0;
  for (const [workflow, cutoff] of cutoffs)
    removed += await lookAt(pool, { workflow, cutoff, isEnded }, cursors);
  return removed;
}
