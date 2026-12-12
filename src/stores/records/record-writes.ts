import { randomUUID } from "node:crypto";
import type { NewTurn, Turn } from "@agboss/core";
import type { StatusContext } from "@agboss/core/stores";
import { changesOf } from "../../connection/query.js";
import type { MySqlPool } from "../../connection/pool.js";
import { jsonOf } from "../rows.js";
import { appendRecordStatus } from "../status-log.js";

/** Appended records: one transaction with the thread's activity and the status-history row. */

/**
 * A write to a thread's record is its activity: what a memory's `ttl` counts from (#1303). The
 * statement locks the thread's row (the first lock of a record write), and a swept thread matches nothing.
 */
export const TOUCH = `UPDATE agboss_threads SET last_active_at = ?
  WHERE tenant_id = ? AND id = ? AND NOT is_swept`;

const INSERT = `INSERT INTO agboss_execution_records (id, run_id, tenant_id, thread_id, workflow,
    created_at, task, reply_with, status, stop_reason, route, steps, cost_usd, prompt_version,
    model_version, replay_of, config_version, config_hash)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Appends a record in one transaction with its thread's activity and its status-history row
 * (#1341d): a new id, the `Clock`'s time; its order is the table's sequence. A swept thread (#1303c)
 * takes no record until its owner creates it again. Lock order: the thread's row, then its history lock.
 */
export async function appendRecord(
  pool: MySqlPool,
  record: NewTurn,
  write: { readonly now: Date; readonly context?: StatusContext | undefined },
): Promise<Turn> {
  const { now } = write;
  const stored: Turn = { ...record, id: randomUUID(), createdAt: now.toISOString() };
  await pool.inTransaction(async (client) => {
    const touched = await changesOf(client, TOUCH, [
      now.getTime(),
      stored.tenantId,
      stored.threadId,
    ]);
    if (touched !== 1)
      throw new Error("the thread was swept: its owner restarts it by creating it again");
    await changesOf(client, INSERT, [
      ...[
        stored.id,
        stored.runId,
        stored.tenantId,
        stored.threadId,
        stored.workflow,
        now.getTime(),
      ],
      ...[stored.task, stored.replyWith, stored.status],
      ...[stored.stopReason, jsonOf(stored.route), jsonOf(stored.steps)],
      ...[stored.costUsd, stored.promptVersion, stored.modelVersion, stored.replayOf],
      ...[stored.configVersion, stored.configHash],
    ]);
    await appendRecordStatus(client, stored, {
      status: stored.status,
      context: write.context,
      at: now,
    });
  });
  return stored;
}
