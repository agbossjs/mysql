import type { ExecutionRecordStatus, TurnOutcome } from "@agboss/core";
import type { StatusContext } from "@agboss/core/stores";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { appendRecordStatus } from "../status-log.js";
import { outcomeParameters } from "./record-rows.js";
import { TOUCH } from "./record-writes.js";

/** A record's completion: its outcome, its thread's activity and its status row, in one transaction. */

const COMPLETE = `UPDATE agboss_execution_records SET reply_with = ?, status = ?,
  stop_reason = ?, route = ?, steps = ?, cost_usd = ? WHERE id = ?`;

/** The record's thread, read without a lock: the thread's row is locked before the record's. */
const THREAD_OF = "SELECT tenant_id, thread_id FROM agboss_execution_records WHERE id = ?";

/** The thread's row, locked first (as every writer of its records locks it first): a sweep of the thread waits. */
const LOCK_THREAD = "SELECT 1 AS one FROM agboss_threads WHERE tenant_id = ? AND id = ? FOR UPDATE";

/** The record's row locked and read, still the one `THREAD_OF` found. */
const LOCK_RECORD = "SELECT tenant_id, thread_id FROM agboss_execution_records WHERE id = ?";

/** The compare-and-set of `completeIfStatus`: the lock is taken on the row only while its status is the expected one. */
const EXPECTED_STATUS = " AND status = ?";

/** Locks the row the statement names until the transaction ends. */
const ROW_LOCK = " FOR UPDATE";

const ThreadOf = z.object({ tenant_id: z.string(), thread_id: z.string() });

/**
 * Writes the outcome, the thread's activity and its status row in one transaction; with `expected`,
 * only while the record's status is it — the record's row is locked and compared, then written.
 */
export function completeRecord(
  pool: MySqlPool,
  id: string,
  outcome: TurnOutcome,
  write: CompleteWrite,
): Promise<boolean> {
  return pool.inTransaction((client) => completedIn(client, id, outcome, write));
}

/** What a completion writes besides the outcome. */
export interface CompleteWrite {
  readonly now: Date;
  readonly expected?: ExecutionRecordStatus | undefined;
  readonly context?: StatusContext | undefined;
}

/**
 * `completeRecord`'s statements, in the caller's transaction. Lock order: the thread's row, the
 * record's row, the thread's history lock (the order of an append and of the idle sweep too).
 */
export async function completedIn(
  client: Queryable,
  id: string,
  outcome: TurnOutcome,
  write: CompleteWrite,
): Promise<boolean> {
  const found = await firstRowOf(client, THREAD_OF, [id]);
  if (found === undefined) return false;
  const thread = ThreadOf.parse(found);
  await firstRowOf(client, LOCK_THREAD, [thread.tenant_id, thread.thread_id]);
  const row = await firstRowOf(
    client,
    `${LOCK_RECORD}${write.expected === undefined ? "" : EXPECTED_STATUS}${ROW_LOCK}`,
    write.expected === undefined ? [id] : [id, write.expected],
  );
  if (row === undefined) return false;
  const { tenant_id: tenantId, thread_id: threadId } = ThreadOf.parse(row);
  await changesOf(client, COMPLETE, [...outcomeParameters(outcome), id]);
  await changesOf(client, TOUCH, [write.now.getTime(), tenantId, threadId]);
  await appendRecordStatus(
    client,
    { tenantId, threadId },
    { status: outcome.status, context: write.context, at: write.now },
  );
  return true;
}
