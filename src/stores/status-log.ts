import {
  StatusTrigger,
  ThreadStatus,
  type NewStatusTransition,
  type ThreadStatusTransition,
} from "@agboss/core";
import { ActorShape, type StatusContext } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../connection/query.js";
import { guardedValue } from "./actors/mysql-actors.js";
import { Instant, jsonOf } from "./rows.js";

/**
 * The status history of a thread (agbossjs/agboss#1341d) on MySQL: one row of
 * `agboss_thread_status_transitions` per change of the thread's status, written in the very
 * transaction of the change — a lease's mark or a record's status write — so a crash between the
 * change and its row is impossible by construction. The rules that say which write is a change are
 * the core's, restated here from its public enums.
 */

interface Thread {
  readonly tenantId: string;
  readonly threadId: string;
}

/**
 * The lock that orders the history's writers of one thread: two transactions of one thread would
 * otherwise read the same last row and both write its next `seq`. The thread's row of
 * `agboss_thread_locks`, seeded and locked exclusively by one statement (an `INSERT … ON DUPLICATE
 * KEY UPDATE` takes the row's exclusive lock whether it inserts it or finds it) — the last lock of
 * the global order. A constant of its own, so the mutation shard drops it.
 */
const LOCK_THREAD = `INSERT INTO agboss_thread_locks (tenant_id, thread_id) VALUES (?, ?) AS incoming
  ON DUPLICATE KEY UPDATE thread_id = incoming.thread_id`;

const TransitionRow = z.object({
  tenant_id: z.string(),
  thread_id: z.string(),
  seq: z.number().int(),
  from_status: z.enum(ThreadStatus).nullable(),
  to_status: z.enum(ThreadStatus),
  status_trigger: z.enum(StatusTrigger),
  reason: z.string().nullable(),
  actor: z.string().nullable(),
  lease_token: z.number().int().nullable(),
  at: Instant,
});

/** A stored row → a transition. */
export function transitionOfRow(row: unknown): ThreadStatusTransition {
  const r = TransitionRow.parse(row);
  return {
    tenantId: r.tenant_id,
    threadId: r.thread_id,
    seq: r.seq,
    fromStatus: r.from_status,
    toStatus: r.to_status,
    trigger: r.status_trigger,
    ...(r.reason === null ? {} : { reason: r.reason }),
    ...(r.actor === null ? {} : { actor: r.actor }),
    ...(r.lease_token === null ? {} : { leaseToken: r.lease_token }),
    at: r.at,
  };
}

/** The statuses a stop or a cancel under way keeps the thread in while its record moves through `running`. */
const ENDING: readonly (ThreadStatus | undefined)[] = [
  ThreadStatus.Stopping,
  ThreadStatus.Cancelling,
];

/** The reason, actor and lease token of a command's context, those it gave. */
const detailsOf = (context: StatusContext | undefined) => ({
  ...(context?.reason === undefined ? {} : { reason: context.reason }),
  ...(context?.actor === undefined ? {} : { actor: context.actor }),
  ...(context?.leaseToken === undefined ? {} : { leaseToken: context.leaseToken }),
});

/**
 * The row a status change writes, or `undefined` when it changes nothing: a repeated command, or a
 * write that leaves the thread's status as it was, is not a transition; a stop or cancel under way
 * moves its record through `running` while it ends, and the thread is still stopping or cancelling.
 */
export function transitionOf(
  next: NewStatusTransition,
  last: ThreadStatusTransition | undefined,
  at: Date,
): ThreadStatusTransition | undefined {
  if (last?.toStatus === next.toStatus) return undefined;
  if (next.toStatus === ThreadStatus.Running && ENDING.includes(last?.toStatus)) return undefined;
  const { reason, actor, leaseToken, ...base } = next;
  return {
    ...base,
    seq: (last?.seq ?? 0) + 1,
    fromStatus: last?.toStatus ?? null,
    ...detailsOf({ reason, actor, leaseToken }),
    at,
  };
}

/** The thread status each record status makes, and what made it when no command says so. */
const RECORD_STATUS: Readonly<
  Record<string, { readonly status: ThreadStatus; readonly trigger: StatusTrigger } | undefined>
> = {
  running: { status: ThreadStatus.Running, trigger: StatusTrigger.Start },
  paused: { status: ThreadStatus.Paused, trigger: StatusTrigger.Ask },
  answered: { status: ThreadStatus.Finished, trigger: StatusTrigger.Finish },
  guarded: { status: ThreadStatus.Finished, trigger: StatusTrigger.Finish },
  failed: { status: ThreadStatus.Failed, trigger: StatusTrigger.Fail },
  stopped: { status: ThreadStatus.Stopped, trigger: StatusTrigger.Stop },
  cancelled: { status: ThreadStatus.Cancelled, trigger: StatusTrigger.Cancel },
};

/**
 * The transition a record's status write makes, from the statuses alone (a command's context
 * overrides the trigger): `undefined` for a status that is no thread status (`queued`, `written`).
 */
export function recordTransitionOf(
  thread: Thread,
  recordStatus: string,
  last: ThreadStatusTransition | undefined,
  context: StatusContext | undefined,
): NewStatusTransition | undefined {
  const made = RECORD_STATUS[recordStatus];
  if (made === undefined) return undefined;
  return {
    ...thread,
    toStatus: context?.toStatus ?? made.status,
    trigger: context?.trigger ?? triggerOf(made, last),
    ...detailsOf(context),
  };
}

/** What made the change when no command says: a record running again after a pause is a resume. */
function triggerOf(
  made: { readonly status: ThreadStatus; readonly trigger: StatusTrigger },
  last: ThreadStatusTransition | undefined,
): StatusTrigger {
  const wasPaused =
    last?.toStatus === ThreadStatus.Paused || last?.toStatus === ThreadStatus.DualPaused;
  return made.status === ThreadStatus.Running && wasPaused ? StatusTrigger.Resume : made.trigger;
}

/** The thread's last row, read inside the caller's transaction (after the thread's lock). */
async function lastOf(
  client: Queryable,
  thread: Thread,
): Promise<ThreadStatusTransition | undefined> {
  const row = await firstRowOf(
    client,
    `SELECT * FROM agboss_thread_status_transitions WHERE tenant_id = ? AND thread_id = ?
     ORDER BY seq DESC LIMIT 1`,
    [thread.tenantId, thread.threadId],
  );
  return row === undefined ? undefined : transitionOfRow(row);
}

/** Locks the thread's history for the caller's transaction (the last lock of the global order). */
export async function lockThread(client: Queryable, thread: Thread): Promise<void> {
  await changesOf(client, LOCK_THREAD, [thread.tenantId, thread.threadId]);
}

/**
 * Appends `next` to the thread's history in the caller's transaction, unless it changes nothing.
 * The thread's writers are ordered by its lock first.
 */
export async function appendStatus(
  client: Queryable,
  next: NewStatusTransition,
  at: Date,
): Promise<void> {
  await lockThread(client, next);
  const written = transitionOf(next, await lastOf(client, next), at);
  if (written === undefined) return;
  // the actor of the change as the write guard keeps it: an anonymised actor never comes back under its id (#1471)
  const actor =
    written.actor === undefined
      ? undefined
      : await guardedValue(client, written.tenantId, ActorShape.Transition, written.actor);
  await changesOf(
    client,
    `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, from_status,
       to_status, status_trigger, reason, actor, lease_token, at, actor_ids)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ...[written.tenantId, written.threadId, written.seq, written.fromStatus],
      ...[written.toStatus, written.trigger],
      written.reason ?? null,
      actor?.value ?? null,
      written.leaseToken ?? null,
      written.at.getTime(),
      jsonOf(actor?.ids ?? []),
    ],
  );
}

/**
 * The status change a write of record status `status` makes, appended in the write's own
 * transaction: a crash between the status and its row is impossible.
 */
export async function appendRecordStatus(
  client: Queryable,
  thread: Thread,
  write: {
    readonly status: string;
    readonly context: StatusContext | undefined;
    readonly at: Date;
  },
): Promise<void> {
  await lockThread(client, thread);
  const next = recordTransitionOf(
    thread,
    write.status,
    await lastOf(client, thread),
    write.context,
  );
  if (next !== undefined) await appendStatus(client, next, write.at);
}

/** The thread's history, oldest first. */
export async function historyOf(
  client: Queryable,
  thread: Thread,
): Promise<readonly ThreadStatusTransition[]> {
  const rows = await rowsOf(
    client,
    `SELECT * FROM agboss_thread_status_transitions WHERE tenant_id = ? AND thread_id = ?
     ORDER BY seq`,
    [thread.tenantId, thread.threadId],
  );
  return rows.map(transitionOfRow);
}

/** Removes the thread's rows and its lock row (its history's keep-time ran out, or its tree was forgotten). */
export async function forgottenStatus(database: Queryable, thread: Thread): Promise<void> {
  for (const table of ["agboss_thread_status_transitions", "agboss_thread_locks"])
    await changesOf(database, `DELETE FROM ${table} WHERE tenant_id = ? AND thread_id = ?`, [
      thread.tenantId,
      thread.threadId,
    ]);
}
