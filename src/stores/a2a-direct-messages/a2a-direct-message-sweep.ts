import { A2ADirectMessageState, DIRECT_MESSAGE_CLAIM } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { MESSAGE_KEY } from "../a2a-tasks/a2a-task-rows.js";

/**
 * The sweep of `MySqlA2ADirectMessageRepository.deleteExpired` (agbossjs/agboss#860), in its transaction.
 * Every lock and every removal names one row by its whole primary key (agbossjs/agboss#939): a locking
 * read or a `DELETE` locks (and waits for) every row it scans, and a range or a list of keys is answered
 * by whatever plan the optimizer picks — on MySQL 8.4 a range locks the row past its end, and a list of
 * a hundred keys over a table of a few hundred rows is a scan of the whole table, waiting for a message
 * in flight, its claim or a task's message another session holds. Which rows are candidates is read
 * without a lock; each is locked by its key and its condition read again on the locked row.
 */

type MessageKey = readonly [string, string, string];

const KeyRow = z.object({ tenant_id: z.string(), owner_id: z.string(), message_id: z.string() });

const keysOf = (rows: readonly unknown[]): readonly MessageKey[] =>
  rows.map((row) => {
    const key = KeyRow.parse(row);
    return [key.tenant_id, key.owner_id, key.message_id];
  });

/** The lock a candidate is held under until the transaction ends; a constant of its own. */
const CANDIDATE_LOCK = "FOR UPDATE";

/** What the sweep removes of an endpoint: completed before the cutoff — never a message in flight. */
const EXPIRED = "endpoint = ? AND state = ? AND completed_at < ?";

/** At most `?` candidates, the oldest first: read without a lock. */
const EXPIRED_KEYS = `SELECT tenant_id, owner_id, message_id FROM agboss_a2a_direct_messages WHERE ${EXPIRED}
  ORDER BY completed_at, tenant_id, owner_id, message_id LIMIT ?`;

/** One candidate locked by its key, while it is still one. */
const LOCK_EXPIRED = `SELECT tenant_id FROM agboss_a2a_direct_messages WHERE ${MESSAGE_KEY} AND ${EXPIRED}
  ${CANDIDATE_LOCK}`;

const DELETE_MESSAGE = `DELETE FROM agboss_a2a_direct_messages WHERE ${MESSAGE_KEY}`;

/** The claims left by messages no longer kept (`d` the message row of a claim). */
const NO_ROW = `NOT EXISTS (SELECT 1 FROM agboss_a2a_direct_messages d WHERE d.tenant_id = agboss_a2a_messages.tenant_id
  AND d.owner_id = agboss_a2a_messages.owner_id AND d.message_id = agboss_a2a_messages.message_id)`;

/** A removed message's claim, unless a message was kept under its id meanwhile. */
const DELETE_CLAIM = `DELETE FROM agboss_a2a_messages WHERE ${MESSAGE_KEY} AND task_id = ? AND ${NO_ROW}`;

/**
 * Removes at most `limit` completed messages of the endpoint accepted before `cutoff`, the oldest first,
 * with their ids' claims: every candidate locked first, then the rows, then the claims. How many went.
 */
export async function removedExpired(
  database: Queryable,
  endpoint: string,
  cutoff: Date,
  limit: number,
): Promise<number> {
  const at = [endpoint, A2ADirectMessageState.Completed, cutoff.getTime()];
  const gone: MessageKey[] = [];
  for (const key of keysOf(await rowsOf(database, EXPIRED_KEYS, [...at, limit])))
    if ((await firstRowOf(database, LOCK_EXPIRED, [...key, ...at])) !== undefined) gone.push(key);
  for (const key of gone) await changesOf(database, DELETE_MESSAGE, key);
  for (const key of gone) await changesOf(database, DELETE_CLAIM, [...key, DIRECT_MESSAGE_CLAIM]);
  return gone.length;
}

/** Whose claims `freedClaims` frees: of the endpoint, made before the cutoff, with no row. */
const ORPHAN = `task_id = ? AND saved_at < ? AND endpoint = ? AND ${NO_ROW}`;

/** At most `?` orphans, the oldest first: read without a lock. */
const ORPHAN_KEYS = `SELECT tenant_id, owner_id, message_id FROM agboss_a2a_messages WHERE ${ORPHAN}
  ORDER BY saved_at, tenant_id, owner_id, message_id LIMIT ?`;

/** One claim locked by its key: a `saveIfAbsent` that holds it is waited for. */
const LOCK_CLAIM = `SELECT tenant_id FROM agboss_a2a_messages WHERE ${MESSAGE_KEY} ${CANDIDATE_LOCK}`;

/** One claim removed while it is still an orphan: its read sees every row the saves waited for kept. */
const DELETE_ORPHAN = `DELETE FROM agboss_a2a_messages WHERE ${MESSAGE_KEY} AND ${ORPHAN}`;

/**
 * Frees at most `limit` ids the direct messages claimed before `cutoff` whose row is gone (a failed
 * attempt's), oldest first, in the sweep's transaction (bounded work): the claims locked `FOR UPDATE`
 * first — a `saveIfAbsent` holding one is waited for — then deleted by a statement of their own, whose
 * read sees every row those saves kept.
 */
export async function freedClaims(
  database: Queryable,
  endpoint: string,
  cutoff: Date,
  limit: number,
): Promise<void> {
  const at = [DIRECT_MESSAGE_CLAIM, cutoff.getTime(), endpoint];
  const orphans = keysOf(await rowsOf(database, ORPHAN_KEYS, [...at, limit]));
  for (const key of orphans) await rowsOf(database, LOCK_CLAIM, key);
  for (const key of orphans) await changesOf(database, DELETE_ORPHAN, [...key, ...at]);
}
