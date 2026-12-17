import { z } from "zod";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";

/**
 * The retention of `MySqlOutboundCallRepository.deleteExpired` (agbossjs/mysql#4), in its transaction. Every
 * removal names one call by its id: a `DELETE` locks (and waits for) every row it scans, and by a range of
 * `expires_at` the optimizer answers with a scan of the table, or a range that locks the row past its end — on
 * MySQL 8.4 the sweep waited for a call a move held (the first not yet expired, or any) and failed with
 * ER_LOCK_WAIT_TIMEOUT (1205). Which calls are candidates is read without a lock; each is removed by its id, its
 * expiry read again on the locked row.
 */

/** What expired: an ended call whose `expires_at` has come; one with none (`Ttl.Forever`, pending) never. */
const EXPIRED = "expires_at IS NOT NULL AND expires_at <= ?";

/** The candidates: read without a lock. */
const EXPIRED_IDS = `SELECT CAST(id AS CHAR) AS id FROM agboss_outbound_calls WHERE ${EXPIRED}`;

/**
 * The candidate's expiry read again on its locked row: a failed call a move claimed again meanwhile (pending, no
 * expiry) waited for and kept. A guard of its own, so the mutation shard drops it.
 */
const STILL_EXPIRED = `AND ${EXPIRED}`;

const DELETE_EXPIRED = `DELETE FROM agboss_outbound_calls WHERE id = CAST(? AS UNSIGNED) ${STILL_EXPIRED}`;

const IdRow = z.object({ id: z.string() });

/** Removes the ended calls whose `expires_at` has come by `now` (ms), each by its id; how many went. */
export async function removedExpiredCalls(database: Queryable, now: number): Promise<number> {
  let removed = 0;
  for (const row of await rowsOf(database, EXPIRED_IDS, [now]))
    removed += await changesOf(database, DELETE_EXPIRED, [IdRow.parse(row).id, now]);
  return removed;
}
