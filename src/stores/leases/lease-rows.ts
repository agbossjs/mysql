import type { ExecutionLease } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { z } from "zod";
import { firstRowOf, type Queryable } from "../../connection/query.js";
import { Flag, Whole } from "../rows.js";

/** The lease row of a tree (`agboss_execution_leases`), as the lease store reads and locks it. */

/** The tree's lease row: the root's own key. */
export const LEASE_WHERE = "WHERE tenant_id = ? AND root_execution_id = ?";

/**
 * The lock of every read that decides a take, a renewal, a yield or a reclaim: the row's writers act
 * in turn, each reading what the one before it committed (a locking read at `READ COMMITTED` reads
 * the latest committed row after its wait), and the store's time is read after it. A constant of its
 * own, so the mutation shard drops it (agbossjs/agboss#1302).
 */
export const ROW_LOCK = "FOR UPDATE";

const LeaseRow = z.object({
  holder_instance_id: z.string(),
  token: Whole,
  expires_at: Whole,
  released: Flag,
  superseded: Flag,
  finished: Flag,
});

export type LeaseRow = z.infer<typeof LeaseRow>;

const LOCKED = `SELECT holder_instance_id, token, expires_at, released, superseded, finished
  FROM agboss_execution_leases ${LEASE_WHERE} ${ROW_LOCK}`;

/** The tree's lease row, locked for the caller's transaction; `undefined` when there is none. */
export async function lockedLeaseRow(
  client: Queryable,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<LeaseRow | undefined> {
  const row = await firstRowOf(client, LOCKED, [tree.tenantId, tree.rootExecutionId]);
  return row === undefined ? undefined : LeaseRow.parse(row);
}

/**
 * Whether `row` is the caller's own lease, still live at `now`: its holder and token, not released,
 * `expires_at > now` — the one boundary of every lease check (agbossjs/agboss#534): at the very
 * moment it ends it is over for its holder too.
 */
export const isHeldLive = (
  row: LeaseRow | undefined,
  held: ExecutionLease,
  now: number,
): row is LeaseRow =>
  row?.holder_instance_id === held.holderInstanceId &&
  row.token === held.token &&
  !row.released &&
  row.expires_at > now;

/** A lease's time left as the store answers it (never below 0). */
export const remainingOf = (expiresAt: number, now: number): Milliseconds =>
  Math.max(0, expiresAt - now) as Milliseconds;
