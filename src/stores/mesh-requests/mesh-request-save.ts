import type { MeshRequestRecord } from "@agboss/core";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { isDuplicateKey } from "../duplicate.js";
import { Flag, Instant, jsonOf } from "../rows.js";
import { KEY, keyOf } from "./mesh-request-rows.js";
import { z } from "zod";

/**
 * `saveIfAbsent` of `MySqlMeshRequestRepository` (agbossjs/agboss#398): admits a key once. MySQL's
 * `ON DUPLICATE KEY UPDATE` has no `WHERE` and counts an insert and an unchanged row alike, so the
 * row is locked first (`FOR UPDATE`): found, it is taken over only when its unanswered lease lapsed
 * (and the tool and the arguments' hash are the same); not found, it is inserted with a plain
 * `INSERT`, whose duplicate key (another instance admitted the key in between) fails the whole
 * transaction — never `INSERT IGNORE` + a lock upgrade, which two instances deadlock on — and the
 * save runs again from the lock.
 */

/** How often a save that lost the insert race to another instance runs again. */
const SAVE_ATTEMPTS = 3;

const LOCK_REQUEST = `SELECT tool, request_hash, locked_until, response IS NOT NULL AS answered
  FROM agboss_mesh_requests WHERE ${KEY} FOR UPDATE`;

const INSERT_REQUEST = `INSERT INTO agboss_mesh_requests (tenant_id, peer, idempotency_key, tool,
  request_hash, attempt_id, created_at, expires_at, locked_until, response)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * The takeover: the new attempt, its time and its lease. The condition is read under the row's lock,
 * and repeated in the statement as its own trailing guard (an unanswered request only).
 */
const TAKE_OVER = `UPDATE agboss_mesh_requests SET attempt_id = ?, created_at = ?, locked_until = ?
  WHERE ${KEY} AND response IS NULL`;

const Held = z.object({
  tool: z.string(),
  request_hash: z.string(),
  locked_until: Instant,
  answered: Flag,
});

/** Whether `held` is an unanswered request of the same tool and arguments whose lease lapsed by `record`. */
function isTakenOver(held: z.infer<typeof Held>, record: MeshRequestRecord): boolean {
  return (
    !held.answered &&
    held.locked_until.getTime() <= Date.parse(record.createdAt) &&
    held.tool === record.tool &&
    held.request_hash === record.requestHash
  );
}

async function savedOnce(client: Queryable, record: MeshRequestRecord): Promise<boolean> {
  const row = await firstRowOf(client, LOCK_REQUEST, keyOf(record));
  if (row === undefined) {
    await changesOf(client, INSERT_REQUEST, [
      record.tenantId,
      record.peer,
      record.idempotencyKey,
      record.tool,
      record.requestHash,
      record.attemptId,
      Date.parse(record.createdAt),
      Date.parse(record.expiresAt),
      Date.parse(record.lockedUntil),
      record.response === undefined ? null : jsonOf(record.response),
    ]);
    return true;
  }
  if (!isTakenOver(Held.parse(row), record)) return false;
  const taken = await changesOf(client, TAKE_OVER, [
    record.attemptId,
    Date.parse(record.createdAt),
    Date.parse(record.lockedUntil),
    ...keyOf(record),
  ]);
  return taken === 1;
}

/** One transaction of a save: its result, or `undefined` for a duplicate key (run again). */
export async function savedIfAbsent(
  transaction: <TResult>(work: (client: Queryable) => Promise<TResult>) => Promise<TResult>,
  record: MeshRequestRecord,
): Promise<boolean> {
  for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
    try {
      return await transaction((client) => savedOnce(client, record));
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }
  throw new Error("a mesh request's key conflicted with another instance's insert, three times");
}
