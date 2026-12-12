import {
  DIRECT_MESSAGE_CLAIM,
  type A2AMessageKey,
  type A2AMessageRecord,
  type A2ATaskKey,
  type A2ATaskRecord,
  type NewA2ATask,
} from "@agboss/core/stores";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { isDuplicateKey } from "../duplicate.js";
import { jsonOf } from "../rows.js";
import {
  MESSAGE_COLUMNS,
  MESSAGE_KEY,
  messageKeyOf,
  messageOf,
  ownerColumnOf,
  taskOf,
} from "./a2a-task-rows.js";

/** The statements of `MySqlA2ATaskRepository` (agbossjs/agboss#824), on a pool or a transaction. */

/** The fields a new task keeps as they came. */
export const taskFieldsOf = (task: NewA2ATask): Omit<A2ATaskRecord, "version" | "statusAt"> => ({
  endpoint: task.endpoint,
  tenantId: task.tenantId,
  taskId: task.taskId,
  ownerId: task.ownerId,
  contextId: task.contextId,
  skill: task.skill,
  status: task.status,
  acceptedAt: task.acceptedAt,
  ...(task.callerPeer === undefined ? {} : { callerPeer: task.callerPeer }),
  ...(task.meshBodyHash === undefined ? {} : { meshBodyHash: task.meshBodyHash }),
});

/**
 * An insert whose only expected conflict is its key's duplicate (the primary key of both tables is
 * their only unique key): `false` for it. A plain `INSERT`, never `INSERT IGNORE`, which would also
 * turn a value longer than its column into a warning and a row never written.
 */
async function insertedOnce(
  database: Queryable,
  sql: string,
  parameters: readonly unknown[],
): Promise<boolean> {
  try {
    await changesOf(database, sql, parameters);
    return true;
  } catch (error) {
    if (isDuplicateKey(error)) return false;
    throw error;
  }
}

export function insertedMessage(database: Queryable, message: A2AMessageRecord): Promise<boolean> {
  return insertedOnce(
    database,
    `INSERT INTO agboss_a2a_messages
       (tenant_id, owner_id, message_id, request_hash, task_id, saved_at, reply, endpoint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ...messageKeyOf(message),
      message.requestHash,
      message.taskId,
      message.savedAt.getTime(),
      message.reply === undefined ? null : jsonOf(message.reply),
      message.endpoint,
    ],
  );
}

export function insertedTask(database: Queryable, task: A2ATaskRecord): Promise<boolean> {
  return insertedOnce(
    database,
    `INSERT INTO agboss_a2a_tasks (tenant_id, task_id, owner_id, context_id, skill, state, status,
       version, accepted_at, status_at, caller_peer, mesh_body_hash, endpoint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      task.tenantId,
      task.taskId,
      ownerColumnOf(task.ownerId),
      task.contextId,
      task.skill,
      task.status.state,
      jsonOf(task.status),
      task.version,
      task.acceptedAt.getTime(),
      task.statusAt.getTime(),
      task.callerPeer ?? null,
      task.meshBodyHash ?? null,
      task.endpoint,
    ],
  );
}

export async function taskAt(
  database: Queryable,
  key: A2ATaskKey,
): Promise<A2ATaskRecord | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT * FROM agboss_a2a_tasks WHERE tenant_id = ? AND task_id = ?`,
    [key.tenantId, key.taskId],
  );
  return row === undefined ? undefined : taskOf(row);
}

export async function messageAt(
  database: Queryable,
  key: A2AMessageKey,
): Promise<A2AMessageRecord | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT ${MESSAGE_COLUMNS} FROM agboss_a2a_messages WHERE ${MESSAGE_KEY}`,
    messageKeyOf(key),
  );
  return row === undefined ? undefined : messageOf(row);
}

/** How often a message whose conflicting row vanished before it was read is inserted again. */
const INSERT_ATTEMPTS = 2;

/**
 * Inserts `message`, or reads the one kept under its key: `undefined` when this call saved it. A
 * conflicting row the retention sweep removed before it was read is inserted again; never
 * `undefined` for a message that is not stored.
 */
export async function savedOrKept(
  database: Queryable,
  message: A2AMessageRecord,
): Promise<A2AMessageRecord | undefined> {
  for (let attempt = 1; attempt <= INSERT_ATTEMPTS; attempt += 1) {
    if (await insertedMessage(database, message)) return undefined;
    const kept = await messageAt(database, message);
    if (kept !== undefined) return kept;
  }
  throw new Error("an A2A message's row conflicted, then was gone, twice: nothing is saved");
}

/**
 * Removes the messages whose task is gone and whose `saved_at` is before `cutoff` (agbossjs/agboss#960):
 * a follow-up saved while the sweep removed its task, which no task's sweep would find. A message
 * and its task are saved in one transaction, so a message without a task is never a new task's. A direct message's claim has no task by design
 * (agbossjs/agboss#860): never an orphan.
 */
export async function sweptOrphanMessagesBefore(
  database: Queryable,
  endpoint: string,
  cutoff: Date,
): Promise<number> {
  return changesOf(
    database,
    `DELETE FROM agboss_a2a_messages WHERE endpoint = ? AND saved_at < ? AND task_id <> ?
       AND NOT EXISTS (SELECT 1 FROM agboss_a2a_tasks t
         WHERE t.tenant_id = agboss_a2a_messages.tenant_id
           AND t.task_id = agboss_a2a_messages.task_id)`,
    [endpoint, cutoff.getTime(), DIRECT_MESSAGE_CLAIM],
  );
}
