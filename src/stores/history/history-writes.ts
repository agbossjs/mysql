import type {
  ExecutionAnomalyMark,
  ExecutionFeedbackEntry,
  ExecutionHistoryRecord,
} from "@agboss/core";
import {
  actorIdsOf,
  ActorShape,
  compactedRecordOf,
  endedStatuses,
  routeSignatureOf,
} from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { guardedValue } from "../actors/mysql-actors.js";
import { checkTreeNotErased } from "../cancel-fence.js";
import { jsonOf, valueOfJson } from "../rows.js";
import { historyRecordOf } from "./history-rows.js";
import {
  compactableOf,
  LOCKED_RECORD,
  SEED,
  seedParametersOf,
  WRITE_ANOMALY,
  WRITE_COMPACTED,
  WRITE_FEEDBACK,
  WRITE_SAVED,
} from "./history-statements.js";

/**
 * The read-modify-write operations of the history store, each in the transaction the caller opened
 * (`READ COMMITTED`): the row is locked (`FOR UPDATE`), its record read as the last committed writer
 * left it, the new record computed here and written back. The row's JSON text is kept whole: what
 * is not named here is carried over as it was. A save maps the incoming record through the actor write guard
 * (agbossjs/agboss#1471) and writes `actor_ids` with it; a feedback entry, an anomaly mark and a compaction change no
 * actor of the record they read under the row's lock — the lock an anonymisation's batch takes too.
 */

/** What a stored record keeps that a finishing save must not overwrite. */
const Kept = z.object({
  startedAt: z.string().optional(),
  feedback: z.array(z.unknown()).optional(),
  anomalies: z.array(z.unknown()).optional(),
  steers: z.array(z.unknown()).optional(),
});

const LockedRow = z.object({ record: z.string() });

const Marks = z.object({ anomalies: z.array(z.object({ code: z.string() })) });

const Whole = z.record(z.string(), z.unknown());

const ids = (tenantId: string, executionId: string): Readonly<Record<string, string>> => ({
  tenantId,
  executionId,
});

/** The locked row's record as a whole object; `undefined` when there is no such row. */
export async function lockedRecordOf(
  client: Queryable,
  tenantId: string,
  executionId: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const row = await firstRowOf(client, LOCKED_RECORD, [tenantId, executionId]);
  if (row === undefined) return undefined;
  const text = LockedRow.parse(row).record;
  return Whole.parse(valueOfJson("history record", text, ids(tenantId, executionId)));
}

/**
 * The save, in the caller's transaction: the erased-tree fence first, then the row seeded and
 * locked (written as given when it is new), then — the record is the incoming one, but the stored
 * row's `startedAt`, `feedback`, `anomalies` and operators' directives (`steers`, agbossjs/agboss#1529)
 * stay (Decision 99), so the keyset position of a row never moves and feedback appended while the
 * execution ran survives the save that ends it. `actor_ids` are the ids the merged record names: a
 * kept directive's actor too, so an anonymisation still finds the row by it.
 */
export async function saveRecord(
  client: Queryable,
  incoming: ExecutionHistoryRecord,
): Promise<void> {
  await checkTreeNotErased(client, incoming, "saveExecutionHistory");
  const guarded = await guardedValue(client, incoming.tenantId, ActorShape.History, incoming);
  const record = guarded.value;
  const parameters = seedParametersOf(record, guarded.ids);
  await changesOf(client, SEED, parameters);
  const stored = await lockedRecordOf(client, record.tenantId, record.executionId);
  const kept = Kept.parse(stored ?? {});
  const merged = {
    ...record,
    ...(kept.startedAt === undefined ? {} : { startedAt: kept.startedAt }),
    ...(kept.feedback === undefined ? {} : { feedback: kept.feedback }),
    ...(kept.anomalies === undefined ? {} : { anomalies: kept.anomalies }),
    ...(kept.steers === undefined ? {} : { steers: kept.steers }),
  };
  await changesOf(client, WRITE_SAVED, [
    record.threadId,
    record.endedAt === undefined ? null : new Date(record.endedAt).getTime(),
    record.workflow.name,
    routeSignatureOf(record.path),
    record.status,
    record.payloadCompacted === true ? 1 : 0,
    jsonOf(merged),
    jsonOf(actorIdsOf(ActorShape.History, merged)),
    record.tenantId,
    record.executionId,
  ]);
}

/** One feedback entry appended to the row of any status; `false`, nothing written, for an unknown execution. */
export async function appendFeedbackTo(
  client: Queryable,
  tenantId: string,
  executionId: string,
  entry: ExecutionFeedbackEntry,
): Promise<boolean> {
  const stored = await lockedRecordOf(client, tenantId, executionId);
  if (stored === undefined) return false;
  const feedback = [...z.array(z.unknown()).parse(stored.feedback), entry];
  await changesOf(client, WRITE_FEEDBACK, [
    jsonOf({ ...stored, feedback }),
    feedback.length,
    tenantId,
    executionId,
  ]);
  return true;
}

/** One anomaly mark per code (the first `markedAt` stays); `false` for an unknown execution. */
export async function markAnomalyOn(
  client: Queryable,
  tenantId: string,
  executionId: string,
  mark: ExecutionAnomalyMark,
): Promise<boolean> {
  const stored = await lockedRecordOf(client, tenantId, executionId);
  if (stored === undefined) return false;
  const { anomalies } = Marks.parse(stored);
  if (anomalies.some((held) => held.code === mark.code)) return true;
  const marked = [...z.array(z.unknown()).parse(stored.anomalies), mark];
  await changesOf(client, WRITE_ANOMALY, [
    jsonOf({ ...stored, anomalies: marked }),
    marked.length,
    tenantId,
    executionId,
  ]);
  return true;
}

/** One batch: its candidates locked, each rewritten in the same transaction; how many. */
export async function compactBatch(client: Queryable, cutoff: Date, size: number): Promise<number> {
  const statuses = [...endedStatuses()];
  const rows = await rowsOf(client, compactableOf(statuses.length), [
    cutoff.getTime(),
    ...statuses,
    size,
  ]);
  for (const row of rows) {
    const record = historyRecordOf(row);
    const compacted = compactedRecordOf(record);
    await changesOf(client, WRITE_COMPACTED, [
      jsonOf(compacted),
      jsonOf(actorIdsOf(ActorShape.History, compacted)),
      record.tenantId,
      record.executionId,
    ]);
  }
  return rows.length;
}
