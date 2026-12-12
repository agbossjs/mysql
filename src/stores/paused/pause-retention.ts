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
 * The index the candidates' lock reads by, forced: a locking read locks every row it scans, and the optimizer
 * answers a short list of keys over a small table with a scan of a secondary index — locking (and waiting for)
 * pauses that are not candidates. By the primary key the list is read as the point ranges it is, as the PostgreSQL
 * statement locks only what its `WHERE` selects.
 */
const BY_KEY = "FORCE INDEX (PRIMARY)";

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

/** How many keys one statement of the removal names. */
const CHUNK = 200;

/** The keys as one `(tenant_id, pause_id) IN (…)` list and its values. */
function inKeys(keys: z.infer<typeof KeysOf>, alias = ""): { sql: string; values: string[] } {
  const prefix = alias === "" ? "" : `${alias}.`;
  return {
    sql: `(${prefix}tenant_id, ${prefix}pause_id) IN (${keys.map(() => "(?, ?)").join(", ")})`,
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
  const list = inKeys(keys, "p");
  return KeysOf.parse(
    await rowsOf(
      database,
      `SELECT p.tenant_id, p.pause_id FROM agboss_pauses p WHERE ${list.sql} AND ${REMOVABLE}`,
      [...list.values, cutoff],
    ),
  );
}

/**
 * The candidates of the removal read as keys, then row-locked chunk by chunk (`BY_KEY`) before anything is decided
 * on them: a notice written to one meanwhile finishes first, and what is read after the lock is what is true.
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
    const list = inKeys(chunk, "p");
    await rowsOf(
      database,
      `SELECT p.tenant_id FROM agboss_pauses p ${BY_KEY} WHERE ${list.sql} ${CANDIDATE_LOCK}`,
      list.values,
    );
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
      const removed = await removableAmong(database, cutoff.getTime(), chunk);
      if (removed.length === 0) continue;
      const list = inKeys(removed);
      await changesOf(database, `DELETE FROM agboss_pauses WHERE ${list.sql}`, list.values);
      await changesOf(database, `DELETE FROM agboss_pause_notices WHERE ${list.sql}`, list.values);
    }
  });
}
