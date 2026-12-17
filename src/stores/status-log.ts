import {
  StatusTrigger,
  ThreadStatus,
  type NewStatusTransition,
  type ThreadStatusTransition,
} from "@agboss/core";
import { ActorShape, transitionOf, type StatusContext } from "@agboss/core/stores";
import { z } from "zod";
import type { MySqlPool } from "../connection/pool.js";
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

/** The reason, actor and lease token of a command's context, those it gave. */
const detailsOf = (context: StatusContext | undefined) => ({
  ...(context?.reason === undefined ? {} : { reason: context.reason }),
  ...(context?.actor === undefined ? {} : { actor: context.actor }),
  ...(context?.leaseToken === undefined ? {} : { leaseToken: context.leaseToken }),
});

/**
 * The row a status change writes, or `undefined` when it changes nothing: the core's rule (a repeated command, a write
 * that leaves the status as it was — never a steer's, whose row is the event itself, agbossjs/agboss#1529 —, a stop or
 * cancel under way moving its record through `running`).
 */
export { transitionOf };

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
export async function lastStatusOf(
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
  const written = transitionOf(next, await lastStatusOf(client, next), at);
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
    await lastStatusOf(client, thread),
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

const SeqRow = z.object({ seq: z.number().int() });

/** The thread's rows of the history: read without a lock, under the thread's lock (no writer appends meanwhile). */
const SEQS_OF =
  "SELECT seq FROM agboss_thread_status_transitions WHERE tenant_id = ? AND thread_id = ?";

/**
 * One row of the history and the thread's lock row, each by its whole primary key (agbossjs/agboss#939): a
 * `DELETE` by the key's prefix (`tenant_id = ? AND thread_id = ?`) is planned as a scan of the table when the
 * thread's rows outnumber the table's estimate (as a rolled back removal leaves it), and the scan waits for
 * another thread's row another session holds.
 */
const DELETE_TRANSITION =
  "DELETE FROM agboss_thread_status_transitions WHERE tenant_id = ? AND thread_id = ? AND seq = ?";
const DELETE_LOCK = "DELETE FROM agboss_thread_locks WHERE tenant_id = ? AND thread_id = ?";

/**
 * Removes the thread's rows and its lock row (its history's keep-time ran out, or its tree was forgotten), in the
 * caller's transaction: the thread's lock taken first, as every writer of the history takes it, then each row by
 * its key.
 */
export async function forgottenStatus(database: Queryable, thread: Thread): Promise<void> {
  const key = [thread.tenantId, thread.threadId];
  await lockThread(database, thread);
  for (const row of await rowsOf(database, SEQS_OF, key))
    await changesOf(database, DELETE_TRANSITION, [...key, SeqRow.parse(row).seq]);
  await changesOf(database, DELETE_LOCK, key);
}

/** `forgottenStatus` in a transaction of its own (the store's `forgetStatusHistory`). */
export const statusForgotten = (pool: MySqlPool, thread: Thread): Promise<void> =>
  pool.inTransaction((client) => forgottenStatus(client, thread));
