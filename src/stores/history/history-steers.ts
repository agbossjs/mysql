import { ExecutionSteerStatus, type ExecutionSteerEntry } from "@agboss/core";
import { actorIdsOf, ActorShape } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, type Queryable } from "../../connection/query.js";
import { guardedValue } from "../actors/mysql-actors.js";
import { jsonOf } from "../rows.js";
import { lockedRecordOf } from "./history-writes.js";

/**
 * An execution's operators' directives in its history row (agbossjs/agboss#1529): the record's
 * `steers`, merged by `steerId` under the row's lock (`lockedRecordOf`: `FOR UPDATE`) — the core's
 * `steeredRecordOf`, restated (its public entries carry the entry's type, not the merge) — the entry's
 * actor guarded on write, and the row's `actor_ids` the ids the merged record names, so an
 * anonymisation finds the row by a directive's actor.
 */

const StoredSteer = z.object({
  steerId: z.string(),
  status: z.enum(ExecutionSteerStatus),
  actor: z.object({ id: z.string(), orgId: z.string().optional() }).optional(),
  targetAgent: z.string().optional(),
  createdAt: z.string().optional(),
  settledAt: z.string().optional(),
  consumedBy: z.string().optional(),
  consumedByExecutionId: z.string().optional(),
});

const StoredSteers = z.array(StoredSteer).optional();

/** Whether a directive's status is settled: anything but `Pending` never moves again. */
const isSettled = (entry: ExecutionSteerEntry): boolean =>
  entry.status !== ExecutionSteerStatus.Pending;

/** The fields of a directive's recording: who, for which agent and when — never what settled it. */
const recordingOf = (entry: ExecutionSteerEntry): Partial<ExecutionSteerEntry> => ({
  ...(entry.actor === undefined ? {} : { actor: entry.actor }),
  ...(entry.targetAgent === undefined ? {} : { targetAgent: entry.targetAgent }),
  ...(entry.createdAt === undefined ? {} : { createdAt: entry.createdAt }),
});

/** The defined fields of an entry: a write never blanks what another wrote. */
const definedOf = (entry: ExecutionSteerEntry): Partial<ExecutionSteerEntry> =>
  Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));

/**
 * The directives with `entry` merged by its `steerId`: appended when new; else the recording's
 * fields kept from whichever write had them, and the status and what settled it taken from the
 * incoming write only while the stored one is `Pending` — a settled directive is never moved again,
 * so a consumption that lands before its recording is not undone by it.
 */
export function steersMerged(
  steers: readonly ExecutionSteerEntry[],
  entry: ExecutionSteerEntry,
): readonly ExecutionSteerEntry[] {
  const found = steers.find((one) => one.steerId === entry.steerId);
  if (found === undefined) return [...steers, entry];
  const merged: ExecutionSteerEntry = isSettled(found)
    ? { ...recordingOf(entry), ...definedOf(found), steerId: found.steerId, status: found.status }
    : { ...found, ...definedOf(entry) };
  return steers.map((one) => (one.steerId === entry.steerId ? merged : one));
}

/** The merged record written back, with the actor ids it names. */
const WRITE_STEERS = `UPDATE agboss_execution_history SET record = ?, actor_ids = ?
  WHERE tenant_id = ? AND execution_id = ?`;

/** `recordSteer` in the caller's transaction: `false`, nothing written, without a record. */
export async function recordedHistorySteer(
  client: Queryable,
  key: { readonly tenantId: string; readonly executionId: string },
  entry: ExecutionSteerEntry,
): Promise<boolean> {
  const stored = await lockedRecordOf(client, key.tenantId, key.executionId);
  if (stored === undefined) return false;
  // the entry as the write guard keeps it: an anonymised actor never comes back under its id (agbossjs/agboss#1471)
  const one: { readonly steers: readonly [ExecutionSteerEntry] } = { steers: [entry] };
  const guarded = await guardedValue(client, key.tenantId, ActorShape.History, one);
  const steers = steersMerged(StoredSteers.parse(stored.steers) ?? [], guarded.value.steers[0]);
  const record = { ...stored, steers };
  await changesOf(client, WRITE_STEERS, [
    jsonOf(record),
    jsonOf(actorIdsOf(ActorShape.History, record)),
    key.tenantId,
    key.executionId,
  ]);
  return true;
}
