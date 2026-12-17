import { DIRECT_MESSAGE_CLAIM } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { MESSAGE_KEY, TERMINAL_STATES } from "./a2a-task-rows.js";

/**
 * The recovery sweep of `MySqlA2ATaskRepository.deleteExpired` (#807, #960, #1320), in its transaction. Every lock
 * and every removal names one row by its whole primary key (agbossjs/mysql#4): a `DELETE` locks (and waits for) every
 * row it scans, and a range, a join or a subquery of a `DELETE` is answered by whatever plan the optimizer picks — on
 * MySQL 8.4 a scan of the whole table once the swept rows are a large share of it, and the subquery's rows are read
 * under a shared lock: a task in flight or its message another session holds was waited for. Which rows are
 * candidates is read without a lock; each is locked by its key and its condition read again on the locked row (a
 * locking read's subquery reads without a lock).
 */

type TaskKey = readonly [string, string];
type MessageKey = readonly [string, string, string];

const TaskRow = z.object({ tenant_id: z.string(), task_id: z.string() });
const MessageRow = z.object({
  tenant_id: z.string(),
  owner_id: z.string(),
  message_id: z.string(),
});

const taskKeysOf = (rows: readonly unknown[]): readonly TaskKey[] =>
  rows.map((row) => {
    const key = TaskRow.parse(row);
    return [key.tenant_id, key.task_id];
  });

const messageKeysOf = (rows: readonly unknown[]): readonly MessageKey[] =>
  rows.map((row) => {
    const key = MessageRow.parse(row);
    return [key.tenant_id, key.owner_id, key.message_id];
  });

/** The lock a candidate is held under until the transaction ends; a constant of its own. */
const CANDIDATE_LOCK = "FOR UPDATE";

/** A finished task of the endpoint whose status changed before the cutoff. */
const GONE = `endpoint = ? AND state IN (${TERMINAL_STATES.map(() => "?").join(", ")}) AND status_at < ?`;

/** The endpoint's finished tasks, read without a lock. */
const GONE_KEYS = `SELECT tenant_id, task_id FROM agboss_a2a_tasks WHERE ${GONE} ORDER BY tenant_id, task_id`;

const TASK_KEY = "tenant_id = ? AND task_id = ?";

/** One candidate locked by its key, while it is still one. */
const LOCK_GONE = `SELECT tenant_id FROM agboss_a2a_tasks WHERE ${TASK_KEY} AND ${GONE} ${CANDIDATE_LOCK}`;

/** A removed task's messages, read without a lock (the task's row is held). */
const MESSAGES_OF = `SELECT tenant_id, owner_id, message_id FROM agboss_a2a_messages WHERE ${TASK_KEY}
  ORDER BY owner_id, message_id`;

const DELETE_TASK_MESSAGE = `DELETE FROM agboss_a2a_messages WHERE ${MESSAGE_KEY} AND task_id = ?`;

const DELETE_TASK = `DELETE FROM agboss_a2a_tasks WHERE ${TASK_KEY}`;

/**
 * Removes the endpoint's finished tasks whose status changed before `cutoff` with their messages: every candidate
 * locked first, then each one's messages, then the tasks. How many tasks went.
 */
export async function removedTasks(
  database: Queryable,
  endpoint: string,
  cutoff: Date,
): Promise<number> {
  const at = [endpoint, ...TERMINAL_STATES, cutoff.getTime()];
  const gone: TaskKey[] = [];
  for (const key of taskKeysOf(await rowsOf(database, GONE_KEYS, at)))
    if ((await firstRowOf(database, LOCK_GONE, [...key, ...at])) !== undefined) gone.push(key);
  for (const key of gone)
    for (const message of messageKeysOf(await rowsOf(database, MESSAGES_OF, key)))
      await changesOf(database, DELETE_TASK_MESSAGE, [...message, key[1]]);
  let removed = 0;
  for (const key of gone) removed += await changesOf(database, DELETE_TASK, key);
  return removed;
}

/** A message whose task is gone (`t` the task row of a message). */
const NO_TASK = `NOT EXISTS (SELECT 1 FROM agboss_a2a_tasks t
  WHERE t.tenant_id = agboss_a2a_messages.tenant_id AND t.task_id = agboss_a2a_messages.task_id)`;

/** An orphan of the endpoint saved before the cutoff; a direct message's claim (no task by design) never is one. */
const ORPHAN = `endpoint = ? AND saved_at < ? AND task_id <> ? AND ${NO_TASK}`;

/** The orphans, read without a lock. */
const ORPHAN_KEYS = `SELECT tenant_id, owner_id, message_id FROM agboss_a2a_messages WHERE ${ORPHAN}
  ORDER BY tenant_id, owner_id, message_id`;

/** One orphan locked by its key, while it is still one. */
const LOCK_ORPHAN = `SELECT tenant_id FROM agboss_a2a_messages WHERE ${MESSAGE_KEY} AND ${ORPHAN} ${CANDIDATE_LOCK}`;

const DELETE_MESSAGE = `DELETE FROM agboss_a2a_messages WHERE ${MESSAGE_KEY}`;

/**
 * Removes the messages whose task is gone and whose `saved_at` is before `cutoff` (agbossjs/agboss#960): a follow-up
 * saved while the sweep removed its task, which no task's sweep would find. A message and its task are saved in one
 * transaction, so a message without a task is never a new task's. How many went.
 */
export async function sweptOrphanMessagesBefore(
  database: Queryable,
  endpoint: string,
  cutoff: Date,
): Promise<number> {
  const at = [endpoint, cutoff.getTime(), DIRECT_MESSAGE_CLAIM];
  const orphans: MessageKey[] = [];
  for (const key of messageKeysOf(await rowsOf(database, ORPHAN_KEYS, at)))
    if ((await firstRowOf(database, LOCK_ORPHAN, [...key, ...at])) !== undefined) orphans.push(key);
  let removed = 0;
  for (const key of orphans) removed += await changesOf(database, DELETE_MESSAGE, key);
  return removed;
}
