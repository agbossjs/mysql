import { z } from "zod";
import type { Queryable } from "../../connection/query.js";
import { changesOf, firstRowOf, rowsOf } from "../../connection/query.js";
import { lockThread } from "../status-log.js";

/**
 * The status history of an active thread grows by two rows a run (agbossjs/agboss#1689): `pruneThreadTurns` keeps what the
 * records it kept reach back to, and the transition into the state the thread was in then, so the last row is never removed
 * and the next transition continues the count.
 */

interface Thread {
  readonly tenantId: string;
  readonly threadId: string;
}

const Started = z.object({ created_at: z.number().int() });
const Cut = z.object({ cut: z.number().int().nullable() });
const SeqRow = z.object({ seq: z.number().int() });

/** When the oldest record the thread still holds started (epoch ms); `undefined` when it holds none. */
const OLDEST_START = `SELECT created_at FROM agboss_execution_records WHERE tenant_id = ? AND thread_id = ?
  ORDER BY seq LIMIT 1`;

/** The newest row that began before `since`: the one the cut keeps. Read under the thread's lock. */
const CUT_ROW = `SELECT MAX(seq) AS cut FROM agboss_thread_status_transitions
  WHERE tenant_id = ? AND thread_id = ? AND at < ?`;

/** The rows below the cut, read under the thread's lock (no writer appends meanwhile). */
const BELOW_CUT = `SELECT seq FROM agboss_thread_status_transitions WHERE tenant_id = ? AND thread_id = ? AND seq < ?`;

/** One row by its whole primary key (agbossjs/agboss#939): never by a prefix, which may scan another thread's rows. */
const DELETE_TRANSITION =
  "DELETE FROM agboss_thread_status_transitions WHERE tenant_id = ? AND thread_id = ? AND seq = ?";

/** When the oldest record the thread still holds started; `undefined` when it holds none. */
export async function oldestStartOf(
  client: Queryable,
  thread: Thread,
): Promise<number | undefined> {
  const row = await firstRowOf(client, OLDEST_START, [thread.tenantId, thread.threadId]);
  return row === undefined ? undefined : Started.parse(row).created_at;
}

/**
 * Removes the rows below the newest one that began before `since`, in the caller's transaction, the thread's lock
 * taken first (as every writer of the history takes it). How many rows went.
 */
export async function trimmedStatus(
  client: Queryable,
  thread: Thread,
  since: number,
): Promise<number> {
  await lockThread(client, thread);
  const key = [thread.tenantId, thread.threadId];
  const { cut } = Cut.parse(await firstRowOf(client, CUT_ROW, [...key, since]));
  if (cut === null) return 0;
  let removed = 0;
  for (const row of await rowsOf(client, BELOW_CUT, [...key, cut]))
    removed += await changesOf(client, DELETE_TRANSITION, [...key, SeqRow.parse(row).seq]);
  return removed;
}
