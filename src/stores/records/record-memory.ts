import { randomUUID } from "node:crypto";
import type { NewSummary, Summary, Turn } from "@agboss/core";
import { usd } from "@agboss/core/units";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Instant, Num, Whole } from "../rows.js";
import { RECORD_COLUMNS, recordsOf } from "./record-rows.js";

/**
 * Conversation memory on the records (#77, #120 PR 3): the turns a compaction has not summarised,
 * the turns before one, a turn's position, and each compaction's summaries of a thread — a turn's
 * place is its record's `seq`.
 */

const SummaryRow = z.object({
  id: z.string(),
  tenant_id: z.string(),
  thread_id: z.string(),
  workflow: z.string(),
  memory: z.string(),
  from_record_id: z.string(),
  to_record_id: z.string(),
  turns: Whole,
  text: z.string(),
  cost_usd: Num,
  created_at: Instant,
});

const CountRow = z.object({ count: Whole });

const summaryOf = (row: unknown): Summary => {
  const r = SummaryRow.parse(row);
  return {
    id: r.id,
    tenantId: r.tenant_id,
    threadId: r.thread_id,
    workflow: r.workflow,
    memory: r.memory,
    fromTurnId: r.from_record_id,
    toTurnId: r.to_record_id,
    turns: r.turns,
    text: r.text,
    costUsd: usd(r.cost_usd),
    createdAt: r.created_at.toISOString(),
  };
};

/** The `seq` of the record the next `?` names (`NULL` for an unknown id). */
const SEQ_OF = "(SELECT seq FROM agboss_execution_records WHERE id = ?)";

/** The thread's records after the compaction's last summary, oldest first. */
export async function uncoveredRecords(
  database: Queryable,
  tenantId: string,
  threadId: string,
  memory: string,
): Promise<Turn[]> {
  return recordsOf(
    await rowsOf(
      database,
      `SELECT ${RECORD_COLUMNS} FROM agboss_execution_records WHERE tenant_id = ?
       AND thread_id = ? AND seq > COALESCE((SELECT max(to_seq) FROM agboss_execution_summaries
         WHERE tenant_id = ? AND thread_id = ? AND memory = ?), 0)
       ORDER BY seq`,
      [tenantId, threadId, tenantId, threadId, memory],
    ),
  );
}

/** Up to `limit` records of the thread right before `recordId`, oldest first. */
export async function recordsBefore(
  database: Queryable,
  tenantId: string,
  threadId: string,
  recordId: string,
  limit: number,
): Promise<Turn[]> {
  return recordsOf(
    await rowsOf(
      database,
      `SELECT * FROM (SELECT seq, ${RECORD_COLUMNS} FROM agboss_execution_records
         WHERE tenant_id = ? AND thread_id = ? AND seq < ${SEQ_OF}
         ORDER BY seq DESC LIMIT ?) previous ORDER BY seq`,
      [tenantId, threadId, recordId, limit],
    ),
  );
}

/** The 1-based position of a record in its thread. */
export async function turnNumberOf(
  database: Queryable,
  tenantId: string,
  threadId: string,
  recordId: string,
): Promise<number> {
  const row = await firstRowOf(
    database,
    `SELECT count(*) AS count FROM agboss_execution_records
     WHERE tenant_id = ? AND thread_id = ? AND seq <= ${SEQ_OF}`,
    [tenantId, threadId, recordId],
  );
  return CountRow.parse(row).count;
}

/** Adds a summary of a run of turns: its bounds kept as their records' `seq`. */
export async function addSummary(
  database: Queryable,
  summary: NewSummary,
  now: Date,
): Promise<Summary> {
  const stored: Summary = { ...summary, id: randomUUID(), createdAt: now.toISOString() };
  await changesOf(
    database,
    `INSERT INTO agboss_execution_summaries (id, tenant_id, thread_id, workflow, memory,
       from_record_id, to_record_id, from_seq, to_seq, turns, text, cost_usd, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ${SEQ_OF}, ${SEQ_OF}, ?, ?, ?, ?)`,
    [
      ...[stored.id, stored.tenantId, stored.threadId, stored.workflow, stored.memory],
      ...[stored.fromTurnId, stored.toTurnId, stored.fromTurnId, stored.toTurnId],
      ...[stored.turns, stored.text, stored.costUsd, now.getTime()],
    ],
  );
  return stored;
}

/** The compaction's newest `limit` summaries of the thread, oldest first. */
export async function latestSummariesOf(
  database: Queryable,
  tenantId: string,
  threadId: string,
  memory: string,
  limit: number,
): Promise<Summary[]> {
  const rows = await rowsOf(
    database,
    `SELECT * FROM (SELECT * FROM agboss_execution_summaries
       WHERE tenant_id = ? AND thread_id = ? AND memory = ?
       ORDER BY to_seq DESC LIMIT ?) newest ORDER BY to_seq`,
    [tenantId, threadId, memory, limit],
  );
  return rows.map(summaryOf);
}

/** How many summaries the compaction keeps of the thread. */
export async function summaryCountOf(
  database: Queryable,
  tenantId: string,
  threadId: string,
  memory: string,
): Promise<number> {
  const row = await firstRowOf(
    database,
    `SELECT count(*) AS count FROM agboss_execution_summaries
     WHERE tenant_id = ? AND thread_id = ? AND memory = ?`,
    [tenantId, threadId, memory],
  );
  return CountRow.parse(row).count;
}
