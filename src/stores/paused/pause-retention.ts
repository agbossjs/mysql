import type { PausePage } from "@agboss/core/stores";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { assertInstants } from "./pause-instants.js";
import { pageOf } from "./pause-scans.js";

/**
 * The retention's look and delete (agbossjs/agboss#939, I11): what a retention removes, read by pages before the
 * one removal, then removed with its mailboxes in one transaction whose candidates are row-locked first.
 */

/**
 * The retention's reads, each a constant of its own so the mutation shard drops it
 * (agbossjs/agboss#1302): the status of what is removable (a pause resolved and not yet taken is
 * neither removed nor locked), the replacement and the mailboxes of the pause itself (another
 * tenant's or another pause's do not keep it), and the candidates' row lock.
 */
const CLOSED = "AND p.status IN ('taken', 'cancelled')";
const OF_PAUSE_REPLACEMENT = "AND r.tenant_id = p.tenant_id";
const OF_PAUSE_MAILBOXES = "AND n.tenant_id = p.tenant_id AND n.pause_id = p.pause_id";
const CANDIDATE_LOCK = "FOR UPDATE";

/**
 * One candidate's row lock, by its whole primary key (agbossjs/agboss#939): a locking read locks (and waits for)
 * every row it scans, and a list of keys is answered by whatever plan the optimizer picks — a scan of the primary
 * key for a list of a hundred keys or more over a table of a few hundred rows, whatever index is forced, waiting
 * for a pending pause another session holds. An equality on the whole primary key is one row, whatever the plan or
 * the table's size: the lock never reaches a pause that is not a candidate, as the PostgreSQL statement locks only
 * what its `WHERE` selects. Retention is background work: one statement per candidate, in its transaction.
 */
const LOCK_ONE = `SELECT p.tenant_id FROM agboss_pauses p WHERE p.tenant_id = ? AND p.pause_id = ? ${CANDIDATE_LOCK}`;

/**
 * A removed pause by its whole primary key, its mailboxes by the key's prefix (`tenant_id`, `pause_id`): a `DELETE`
 * locks what it scans as a locking read does, and a list of keys was answered by a scan of the whole table, waiting
 * for a pause another session holds.
 */
const DELETE_PAUSE = "DELETE FROM agboss_pauses WHERE tenant_id = ? AND pause_id = ?";
const DELETE_MAILBOXES = "DELETE FROM agboss_pause_notices WHERE tenant_id = ? AND pause_id = ?";

/**
 * What the retention removes: closed, resolved before `?` (a pause never resolved has no
 * `resolved_at`, which is never before anything), with no live mailbox (I11) and no replacement of it still stored.
 */
const REMOVABLE = `p.resolved_at < ? ${CLOSED}
  AND NOT (p.reassigned_to IS NOT NULL AND EXISTS (SELECT 1 FROM agboss_pauses r
    WHERE r.pause_id = p.reassigned_to ${OF_PAUSE_REPLACEMENT}))
  AND NOT EXISTS (SELECT 1 FROM agboss_pause_notices n
    WHERE NOT n.is_dead AND n.delivered < JSON_LENGTH(n.notices) ${OF_PAUSE_MAILBOXES})`;

const KeysOf = z.array(z.object({ tenant_id: z.string(), pause_id: z.string() }));

/** How many keys one decision of the removal names. */
const CHUNK = 200;

/** The keys as one `(tenant_id, pause_id) IN (…)` list and its values. */
function inKeys(keys: z.infer<typeof KeysOf>): { sql: string; values: string[] } {
  return {
    sql: `(tenant_id, pause_id) IN (${keys.map(() => "(?, ?)").join(", ")})`,
    values: keys.flatMap((key) => [key.tenant_id, key.pause_id]),
  };
}

/** A page of what `deleteClosedBefore(cutoff)` removes, in the insertion order (`seq`), after the cursor. */
export async function closedBefore(
  pool: MySqlPool,
  cutoff: Date,
  after: string,
  limit: number,
): Promise<PausePage> {
  assertInstants("pause scan", { cutoff });
  const rows = await rowsOf(
    pool,
    `SELECT p.record, p.seq FROM agboss_pauses p WHERE p.seq > ? AND ${REMOVABLE}
     ORDER BY p.seq LIMIT ?`,
    [Number(after), cutoff.getTime(), limit + 1],
  );
  return pageOf(rows, limit);
}

/** The removable ones among `keys` (candidates already locked): read after the lock, so a notice written meanwhile keeps its pause. */
async function removableAmong(
  database: Queryable,
  cutoff: number,
  keys: z.infer<typeof KeysOf>,
): Promise<z.infer<typeof KeysOf>> {
  const list = inKeys(keys);
  return KeysOf.parse(
    await rowsOf(
      database,
      `SELECT p.tenant_id, p.pause_id FROM agboss_pauses p WHERE ${list.sql} AND ${REMOVABLE}`,
      [...list.values, cutoff],
    ),
  );
}

/**
 * The candidates of the removal read as keys, then row-locked one by one (`LOCK_ONE`) before anything is decided
 * on them: a notice written to one meanwhile finishes first, and what is read after the lock is what is true.
 * They are decided on by chunks.
 */
async function lockedCandidates(
  database: Queryable,
  cutoff: number,
): Promise<readonly z.infer<typeof KeysOf>[]> {
  const candidates = KeysOf.parse(
    await rowsOf(
      database,
      `SELECT p.tenant_id, p.pause_id FROM agboss_pauses p WHERE p.resolved_at < ? ${CLOSED}`,
      [cutoff],
    ),
  );
  const chunks: z.infer<typeof KeysOf>[] = [];
  for (let from = 0; from < candidates.length; from += CHUNK) {
    const chunk = candidates.slice(from, from + CHUNK);
    for (const key of chunk) await rowsOf(database, LOCK_ONE, [key.tenant_id, key.pause_id]);
    chunks.push(chunk);
  }
  return chunks;
}

/**
 * Removes what `closedBefore` lists and their mailboxes, in one transaction. The candidates are
 * row-locked first (a notice written to one meanwhile finishes before), and the removal reads the
 * mailboxes after the lock: a pause with a notice just written is kept.
 */
export async function deleteClosedBefore(pool: MySqlPool, cutoff: Date): Promise<void> {
  assertInstants("pause scan", { cutoff });
  await pool.inLongTransaction(async (database) => {
    for (const chunk of await lockedCandidates(database, cutoff.getTime())) {
      for (const key of await removableAmong(database, cutoff.getTime(), chunk)) {
        await changesOf(database, DELETE_PAUSE, [key.tenant_id, key.pause_id]);
        await changesOf(database, DELETE_MAILBOXES, [key.tenant_id, key.pause_id]);
      }
    }
  });
}
