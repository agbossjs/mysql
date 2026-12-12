import { OutboundCallLeaseState, type OutboundCallLease } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { Flag, Whole } from "../rows.js";
import { STORE_NOW } from "../store-time.js";

/**
 * `MySqlOutboundCallRepository.leaseStateOf` (agbossjs/agboss#508), in the caller's transaction:
 * the lease row `SELECT … FOR UPDATE` — a renewal, a yield, a reclaim or a take of it waits, or has
 * landed and is what is read — then, for an expired one still at the token, the close: released at
 * its token and `superseded`, so its holder can neither renew, yield, reclaim nor write under it
 * again, and the next take names it as `takenOverFrom`. A late renewal and the close never both
 * win: whichever locks the row first decides what the other finds.
 */

/** The lock of the lease row: a constant of its own, so the mutation shard drops it (agbossjs/agboss#1302). */
const ROW_LOCK = "FOR UPDATE";

const LOCK_LEASE = `SELECT token, released FROM agboss_execution_leases
  WHERE tenant_id = ? AND root_execution_id = ? ${ROW_LOCK}`;

/**
 * The close names the lease's token although the transaction already holds the row and read that
 * token: nothing can change it between the two statements while `LOCK_LEASE`'s `FOR UPDATE` holds, so
 * no test can fail without this clause. It stays as the last guard should that lock ever be dropped
 * or reordered (the closing of a lease at another holder's token would release a live lease).
 */
// Stryker disable next-line StringLiteral: equivalent while LOCK_LEASE's FOR UPDATE holds the row (see above)
const SAME_TOKEN = "AND token = ?";

/**
 * Closes the lease at its token once it expired by the store's time (agbossjs/agboss#533: the
 * database's, the first parameter null), read in this statement — the row already locked by this
 * transaction.
 */
const CLOSE = `UPDATE agboss_execution_leases SET released = 1, superseded = 1
  WHERE tenant_id = ? AND root_execution_id = ? ${SAME_TOKEN}
    AND expires_at <= ${STORE_NOW}`;

const LeaseRow = z.object({ token: Whole, released: Flag });

/**
 * The lease's state at its token as of the store's time (`now`: the database's when `null`); an
 * expired one is closed now.
 */
export async function leaseStateIn(
  client: Queryable,
  lease: OutboundCallLease,
  now: number | null,
): Promise<OutboundCallLeaseState> {
  const { tenantId, leaseExecutionId, token } = lease;
  const row = await firstRowOf(client, LOCK_LEASE, [tenantId, leaseExecutionId]);
  const found = row === undefined ? undefined : LeaseRow.parse(row);
  if (found === undefined || found.released || found.token !== token)
    return OutboundCallLeaseState.Ended;
  const closed = await changesOf(client, CLOSE, [tenantId, leaseExecutionId, token, now]);
  return closed === 1 ? OutboundCallLeaseState.LeaseClosed : OutboundCallLeaseState.Live;
}
