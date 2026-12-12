import type { PauseAnswerRecord } from "@agboss/core";
import { assertPauseAnswerInstants } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { jsonOf } from "../rows.js";

/** The permanent log of resolved pauses (`agboss_pause_answers`, one entry per tenant and step key). */

const PauseAnswerRow = z.object({ record: z.string() });

/** The columns of an entry, in `VALUES` order. */
const entryOf = (tenantId: string, rootExecutionId: string, answer: PauseAnswerRecord) => [
  ...[tenantId, rootExecutionId, answer.step.idempotencyKey, answer.askedAt.toISOString()],
  jsonOf(answer),
];

const INSERT = `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record)
  VALUES (?, ?, ?, ?, ?) AS incoming`;

/** A second save of one step key changes nothing: the entry keeps its record. */
const KEEP_FIRST = "ON DUPLICATE KEY UPDATE tenant_id = incoming.tenant_id";

/** The entry of the same step key is overwritten in its record only: it keeps its `seq` and `asked_at`. */
const OVERWRITE = "ON DUPLICATE KEY UPDATE record = incoming.record";

/** Keeps a resolved pause once per tenant and step key (a second save is ignored). */
export async function savePauseAnswer(
  database: Queryable,
  tenantId: string,
  rootExecutionId: string,
  answer: PauseAnswerRecord,
): Promise<void> {
  assertPauseAnswerInstants(answer);
  await changesOf(database, `${INSERT} ${KEEP_FIRST}`, entryOf(tenantId, rootExecutionId, answer));
}

/**
 * Keeps that a pause's answer was not taken (I12): over the entry of the same step key, which keeps
 * its `seq` and `asked_at` — its place in the order — or as a new entry; a `savePauseAnswer` after
 * it is ignored, so in either order the entry says *not taken*.
 */
export async function markPauseAnswerNotTaken(
  database: Queryable,
  tenantId: string,
  rootExecutionId: string,
  answer: PauseAnswerRecord,
): Promise<void> {
  assertPauseAnswerInstants(answer);
  await changesOf(database, `${INSERT} ${OVERWRITE}`, entryOf(tenantId, rootExecutionId, answer));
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
