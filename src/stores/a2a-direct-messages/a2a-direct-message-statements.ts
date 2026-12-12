import {
  DIRECT_MESSAGE_CLAIM,
  directMessageClaimOf,
  A2ADirectMessageSaveStatus,
  type A2ADirectMessageKey,
  type A2ADirectMessageRecord,
  type A2ADirectMessageSave,
  type A2AMessageRecord,
  type NewA2ADirectMessage,
} from "@agboss/core/stores";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import {
  MESSAGE_COLUMNS,
  MESSAGE_KEY,
  messageKeyOf,
  messageOf,
} from "../a2a-tasks/a2a-task-rows.js";
import { insertedMessage } from "../a2a-tasks/a2a-task-statements.js";
import { isDuplicateKey } from "../duplicate.js";
import { directMessageOf } from "./a2a-direct-message-rows.js";

/**
 * The statements of `MySqlA2ADirectMessageRepository` (agbossjs/agboss#860), on a pool or on
 * `saveIfAbsent`'s and the sweep's transactions.
 */

export async function directMessageAt(
  database: Queryable,
  key: A2ADirectMessageKey,
): Promise<A2ADirectMessageRecord | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT * FROM agboss_a2a_direct_messages WHERE ${MESSAGE_KEY}`,
    messageKeyOf(key),
  );
  return row === undefined ? undefined : directMessageOf(row);
}

/**
 * The lock a claim is read under until the transaction ends: the sweep, which deletes a claim only
 * once it holds it `FOR UPDATE`, then waits for this transaction and sees the row it saves — a
 * direct message's row is never left without its claim. A constant of its own, so the mutation
 * shard drops it.
 */
const CLAIM_LOCK = "FOR SHARE";

async function lockedClaimAt(
  database: Queryable,
  key: A2ADirectMessageKey,
): Promise<A2AMessageRecord | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT ${MESSAGE_COLUMNS} FROM agboss_a2a_messages WHERE ${MESSAGE_KEY} ${CLAIM_LOCK}`,
    messageKeyOf(key),
  );
  return row === undefined ? undefined : messageOf(row);
}

/** Inserts the message's row `InFlight`; `false` when a row is kept under its key already. */
async function insertedDirect(
  database: Queryable,
  message: A2ADirectMessageRecord,
): Promise<boolean> {
  try {
    await changesOf(
      database,
      `INSERT INTO agboss_a2a_direct_messages (tenant_id, owner_id, message_id, request_hash, skill,
         context_id, state, attempt_id, calls_model, created_at, started_at, expires_at, caller_peer,
         mesh_body_hash, endpoint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ...messageKeyOf(message),
        message.requestHash,
        message.skill,
        message.contextId,
        message.state,
        message.attemptId,
        message.callsModel,
        message.createdAt.getTime(),
        message.startedAt.getTime(),
        message.expiresAt.getTime(),
        message.callerPeer ?? null,
        message.meshBodyHash ?? null,
        message.endpoint,
      ],
    );
    return true;
  } catch (error) {
    if (isDuplicateKey(error)) return false;
    throw error;
  }
}

/** Whether a claim is another message's: a task's, or a direct one of other content. */
const isOthers = (claim: A2AMessageRecord, message: NewA2ADirectMessage): boolean =>
  claim.taskId !== DIRECT_MESSAGE_CLAIM || claim.requestHash !== message.requestHash;

/**
 * One try of `saveIfAbsent`, in its transaction: the claim inserted, or the one kept read and
 * locked; the row kept, or the id another message's; else the row inserted. `undefined` when a row
 * it conflicted with was gone before it was read (the sweep's): try again.
 */
export async function savedDirectOnce(
  database: Queryable,
  message: NewA2ADirectMessage,
  saved: A2ADirectMessageRecord,
): Promise<A2ADirectMessageSave | undefined> {
  const isClaimed = await insertedMessage(database, directMessageClaimOf(message));
  const claim = isClaimed ? undefined : await lockedClaimAt(database, message);
  if (!isClaimed && claim === undefined) return undefined;
  const kept = await directMessageAt(database, message);
  if (kept !== undefined) return { status: A2ADirectMessageSaveStatus.Kept, message: kept };
  if (claim !== undefined && isOthers(claim, message))
    return { status: A2ADirectMessageSaveStatus.Taken };
  if (await insertedDirect(database, saved))
    return { status: A2ADirectMessageSaveStatus.Saved, message: saved };
  // another instance saved the same message under the claim this one holds too
  const winner = await directMessageAt(database, message);
  return winner === undefined
    ? undefined
    : { status: A2ADirectMessageSaveStatus.Kept, message: winner };
}

/** Keys as `(tenant_id, owner_id, message_id) IN ((?, ?, ?), …)` and their parameters. */
export function inKeys(keys: readonly (readonly [string, string, string])[]): {
  readonly sql: string;
  readonly values: string[];
} {
  return {
    sql: `(tenant_id, owner_id, message_id) IN (${keys.map(() => "(?, ?, ?)").join(", ")})`,
    values: keys.flat(),
  };
}

/** The claims left by messages no longer kept (`d` the message row of a claim). */
const NO_ROW = `NOT EXISTS (SELECT 1 FROM agboss_a2a_direct_messages d WHERE d.tenant_id = agboss_a2a_messages.tenant_id
  AND d.owner_id = agboss_a2a_messages.owner_id AND d.message_id = agboss_a2a_messages.message_id)`;

/** Whose claims `freedClaims` frees: of the endpoint, made before the cutoff, with no row. */
const ORPHAN = `task_id = ? AND saved_at < ? AND endpoint = ? AND ${NO_ROW}`;

/**
 * Frees at most `limit` ids the direct messages claimed before `cutoff` whose row is gone (a
 * failed attempt's), oldest first, in the sweep's transaction (bounded work): the claims locked
 * `FOR UPDATE` first — a `saveIfAbsent` holding one is waited for — then deleted by a second
 * statement, whose read sees every row those saves kept.
 */
export async function freedClaims(
  database: Queryable,
  endpoint: string,
  cutoff: Date,
  limit: number,
): Promise<void> {
  const at = [DIRECT_MESSAGE_CLAIM, cutoff.getTime(), endpoint];
  const locked = await rowsOf(
    database,
    `SELECT ${MESSAGE_COLUMNS} FROM agboss_a2a_messages WHERE ${ORPHAN}
     ORDER BY saved_at, tenant_id, owner_id, message_id LIMIT ? FOR UPDATE`,
    [...at, limit],
  );
  if (locked.length === 0) return;
  const keys = inKeys(locked.map(messageOf).map(messageKeyOf));
  await changesOf(database, `DELETE FROM agboss_a2a_messages WHERE ${keys.sql} AND ${ORPHAN}`, [
    ...keys.values,
    ...at,
  ]);
}
