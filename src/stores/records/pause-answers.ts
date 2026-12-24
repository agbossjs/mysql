import type { PauseAnswerRecord } from "@agboss/core";
import { ActorShape, assertPauseAnswerInstants } from "@agboss/core/stores";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { pauseAnswerOfJson } from "../framework-json.js";
import { guardedValue } from "../actors/mysql-actors.js";
import { jsonOf } from "../rows.js";

/**
 * The permanent log of resolved pauses (`agboss_pause_answers`, one entry per tenant and step key). Every write is one
 * transaction: the record through the actor write guard (agbossjs/agboss#1471) and its `actor_ids` with it.
 */

const PauseAnswerRow = z.object({ record: z.string() });

/** The entry's write: its columns, in `VALUES` order, the record as the write guard left it, in one transaction. */
const writtenEntry = (
  pool: MySqlPool,
  sql: string,
  entry: { readonly tenantId: string; readonly rootExecutionId: string },
  answer: PauseAnswerRecord,
): Promise<number> =>
  pool.inTransaction(async (session) => {
    const guarded = await guardedValue(session, entry.tenantId, ActorShape.AnswerRecord, answer);
    return changesOf(session, sql, [
      ...[entry.tenantId, entry.rootExecutionId],
      ...[answer.step.idempotencyKey, answer.askedAt.toISOString()],
      ...[jsonOf(guarded.value), jsonOf(guarded.ids)],
    ]);
  });

const INSERT = `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
  VALUES (?, ?, ?, ?, ?, ?) AS incoming`;

/** A second save of one step key changes nothing: the entry keeps its record. */
const KEEP_FIRST = "ON DUPLICATE KEY UPDATE tenant_id = incoming.tenant_id";

/** The entry of the same step key is overwritten in its record only: it keeps its `seq` and `asked_at`. */
const OVERWRITE =
  "ON DUPLICATE KEY UPDATE record = incoming.record, actor_ids = incoming.actor_ids";

/** Keeps a resolved pause once per tenant and step key (a second save is ignored). */
export async function savePauseAnswer(
  pool: MySqlPool,
  tenantId: string,
  rootExecutionId: string,
  answer: PauseAnswerRecord,
): Promise<void> {
  assertPauseAnswerInstants(answer);
  await writtenEntry(pool, `${INSERT} ${KEEP_FIRST}`, { tenantId, rootExecutionId }, answer);
}

/**
 * Keeps that a pause's answer was not taken (I12): over the entry of the same step key, which keeps
 * its `seq` and `asked_at` — its place in the order — or as a new entry; a `savePauseAnswer` after
 * it is ignored, so in either order the entry says *not taken*.
 */
export async function markPauseAnswerNotTaken(
  pool: MySqlPool,
  tenantId: string,
  rootExecutionId: string,
  answer: PauseAnswerRecord,
): Promise<void> {
  assertPauseAnswerInstants(answer);
  await writtenEntry(pool, `${INSERT} ${OVERWRITE}`, { tenantId, rootExecutionId }, answer);
}

/** The stored JSON of a tree's resolved pauses, in the order asked (ties in the order kept). */
export async function pauseAnswerTextsOf(
  database: Queryable,
  tenantId: string,
  rootExecutionId: string,
): Promise<readonly string[]> {
  const rows = await rowsOf(
    database,
    `SELECT record FROM agboss_pause_answers WHERE tenant_id = ? AND root_execution_id = ?
     ORDER BY asked_at, seq`,
    [tenantId, rootExecutionId],
  );
  return rows.map((row) => PauseAnswerRow.parse(row).record);
}

/** The tree's resolved pauses as the core's records, in the order asked. */
export async function pauseAnswersOf(
  database: Queryable,
  tenantId: string,
  rootExecutionId: string,
): Promise<PauseAnswerRecord[]> {
  return (await pauseAnswerTextsOf(database, tenantId, rootExecutionId)).map(pauseAnswerOfJson);
}
