import { z } from "zod";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";

/**
 * The retention of `MySqlMeshRequestRepository.deleteExpired` (agbossjs/mysql#4), in its transaction. Every
 * removal names one request by its whole primary key: a `DELETE` locks (and waits for) every row it scans, and
 * by a range of `expires_at` the optimizer answers with a scan of the table, or a range that locks the row past
 * its end — on MySQL 8.4 the sweep waited for a request an attempt held and failed with ER_LOCK_WAIT_TIMEOUT
 * (1205). Which requests are candidates is read without a lock; each is removed by its key, its condition read
 * again on the locked row.
 */

/** What goes: expired, and answered or its lease lapsed. */
const EXPIRED = "expires_at <= ? AND (response IS NOT NULL OR locked_until <= ?)";

/** The candidates: read without a lock. */
const EXPIRED_KEYS = `SELECT tenant_id, peer, idempotency_hash FROM agboss_mesh_requests WHERE ${EXPIRED}`;

/**
 * The candidate's condition read again on its locked row: a request an attempt took over or renewed meanwhile
 * waited for and kept. A guard of its own.
 */
const STILL_EXPIRED = `AND ${EXPIRED}`;

const DELETE_EXPIRED = `DELETE FROM agboss_mesh_requests WHERE tenant_id = ? AND peer = ? AND idempotency_hash = ?
  ${STILL_EXPIRED}`;

const KeyRow = z.object({
  tenant_id: z.string(),
  peer: z.string(),
  idempotency_hash: z.instanceof(Buffer),
});

/** Removes the requests that expired by `now` (ms) and are answered or lapsed, each by its key; how many went. */
export async function removedExpiredRequests(database: Queryable, now: number): Promise<number> {
  let removed = 0;
  for (const found of await rowsOf(database, EXPIRED_KEYS, [now, now])) {
    const row = KeyRow.parse(found);
    removed += await changesOf(database, DELETE_EXPIRED, [
      row.tenant_id,
      row.peer,
      row.idempotency_hash,
      now,
      now,
    ]);
  }
  return removed;
}
