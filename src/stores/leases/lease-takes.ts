import type { ExecutionLease } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { changesOf, type Queryable } from "../../connection/query.js";
import { insertedUnlessDuplicate } from "../duplicate.js";
import { nowOf } from "../fence.js";
import { inheritFence } from "../tree-fence.js";
import { isHeldLive, LEASE_WHERE, lockedLeaseRow, remainingOf } from "./lease-rows.js";

/**
 * The lease's takes and renewals on MySQL (#265, #482, agbossjs/agboss#516, #533), each in the
 * caller's transaction: the tree's lease row locked first (`lockedLeaseRow`), then the store's time
 * read — the database's, after the lock, so the wait never counts as the lease's — then the decision,
 * then the write. Of two instances exactly one takes a free lease: the second waits for the first's
 * lock and reads its committed row (held). A tree with no row yet is taken by an insert; a second
 * insert of the same tree fails on the key (the first one's lease is live) and takes nothing.
 */

/** The new expiry of a lease taken or renewed at `now` for `duration`. */
const expiryOf = (now: number, duration: Milliseconds): number => now + Math.round(duration);

/** A take starts the lease clean: not released, not yielded, not superseded, whatever the row before it was. */
const TAKE_OVER = `UPDATE agboss_execution_leases SET holder_instance_id = ?, token = token + 1, expires_at = ?,
    released = 0, yielded = 0, superseded = 0 ${LEASE_WHERE}`;

const FIRST_TAKE = `INSERT INTO agboss_execution_leases (tenant_id, root_execution_id, holder_instance_id, token,
    expires_at, released, yielded, superseded) VALUES (?, ?, ?, 1, ?, 0, 0, 0)`;

/** What `acquire` asks for. */
export interface Take {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly holderInstanceId: string;
  readonly duration: Milliseconds;
  /** The store's time parameter: `null` for the database's. */
  readonly now: number | null;
}

/**
 * Takes the tree's lease unless another holder's is valid: a new tree gets token 1; a row is taken
 * over — token + 1 — only when it was released or is expired (`expires_at <= now`), never when it is
 * `finished` (agbossjs/agboss#520). An expired (not released) lease, and one an outbound call's check
 * closed as expired (`superseded`, agbossjs/agboss#508), is the new lease's `takenOverFrom`
 * (agbossjs/agboss#501).
 */
export async function takenLease(
  client: Queryable,
  take: Take,
): Promise<ExecutionLease | undefined> {
  const tree = { tenantId: take.tenantId, rootExecutionId: take.rootExecutionId };
  const row = await lockedLeaseRow(client, tree);
  const now = await nowOf(client, take.now);
  const expiresAt = expiryOf(now, take.duration);
  const held = { ...tree, holderInstanceId: take.holderInstanceId };
  const lease = (token: number) => ({
    ...held,
    token,
    expiresAt: new Date(expiresAt),
    remaining: remainingOf(expiresAt, now),
  });
  if (row === undefined) {
    const isFirst = await insertedUnlessDuplicate(client, FIRST_TAKE, [
      ...[tree.tenantId, tree.rootExecutionId, take.holderInstanceId, expiresAt],
    ]);
    return isFirst ? lease(1) : undefined;
  }
  if (row.finished || !(row.released || row.expires_at <= now)) return undefined;
  await changesOf(client, TAKE_OVER, [
    take.holderInstanceId,
    expiresAt,
    tree.tenantId,
    tree.rootExecutionId,
  ]);
  const isTakeover = !row.released || row.superseded;
  return isTakeover
    ? {
        ...lease(row.token + 1),
        takenOverFrom: { holderInstanceId: row.holder_instance_id, token: row.token },
      }
    : lease(row.token + 1);
}

/**
 * Extends the caller's own lease, still live (`isHeldLive`): a lease already over is not revived and
 * a renewal racing another instance's takeover never wins it. Answers the time the lease has left.
 */
export async function renewedLease(
  client: Queryable,
  held: ExecutionLease,
  write: { readonly duration: Milliseconds; readonly now: number | null },
): Promise<Milliseconds | undefined> {
  const row = await lockedLeaseRow(client, held);
  const now = await nowOf(client, write.now);
  if (!isHeldLive(row, held, now)) return undefined;
  const expiresAt = expiryOf(now, write.duration);
  await changesOf(client, `UPDATE agboss_execution_leases SET expires_at = ? ${LEASE_WHERE}`, [
    expiresAt,
    held.tenantId,
    held.rootExecutionId,
  ]);
  return remainingOf(expiresAt, now);
}

/**
 * Marks the caller's own lease yielded (agbossjs/agboss#516): its holder waits for children on any
 * instance. Matched as a renewal matches it, nothing else changes; it answers the time the lease has
 * left (not extended: a yield is no renewal).
 */
export async function yieldedLease(
  client: Queryable,
  held: ExecutionLease,
  now: number | null,
): Promise<Milliseconds | undefined> {
  const row = await lockedLeaseRow(client, held);
  const at = await nowOf(client, now);
  if (row === undefined || !isHeldLive(row, held, at)) return undefined;
  await changesOf(client, `UPDATE agboss_execution_leases SET yielded = 1 ${LEASE_WHERE}`, [
    held.tenantId,
    held.rootExecutionId,
  ]);
  return remainingOf(row.expires_at, at);
}

/**
 * The holder takes its own lease back at the next token (agbossjs/agboss#516), matched as a renewal
 * matches it. Under an `Immediate` external pause or a framework hold the new token inherits the
 * fence in the same transaction, after the lease row (`inheritFence`, the global lock order).
 */
export async function reclaimedLease(
  client: Queryable,
  held: ExecutionLease,
  write: { readonly duration: Milliseconds; readonly now: number | null },
): Promise<ExecutionLease | undefined> {
  const row = await lockedLeaseRow(client, held);
  const now = await nowOf(client, write.now);
  if (row === undefined || !isHeldLive(row, held, now)) return undefined;
  const expiresAt = expiryOf(now, write.duration);
  const token = row.token + 1;
  await changesOf(
    client,
    `UPDATE agboss_execution_leases SET token = ?, yielded = 0, expires_at = ? ${LEASE_WHERE}`,
    [token, expiresAt, held.tenantId, held.rootExecutionId],
  );
  await inheritFence(client, held, token);
  const { tenantId, rootExecutionId, holderInstanceId } = held;
  return {
    ...{ tenantId, rootExecutionId, holderInstanceId, token },
    ...{ expiresAt: new Date(expiresAt), remaining: remainingOf(expiresAt, now) },
  };
}

/** The key, holder and token of `lease`, as a release and a retirement match them. */
const heldBy = (lease: ExecutionLease): readonly [string, string, string, number] => [
  lease.tenantId,
  lease.rootExecutionId,
  lease.holderInstanceId,
  lease.token,
];

/** The caller's own lease, by its holder and token (also past its end or already released). */
const OWN = `${LEASE_WHERE} AND holder_instance_id = ? AND token = ?`;

/**
 * Gives the caller's own lease up; another holder's row is not matched. A lease an outbound call's
 * check closed stays `superseded`; a finished one stays `finished`.
 */
export const RELEASE = `UPDATE agboss_execution_leases SET released = 1 ${OWN}`;

/**
 * Gives the caller's own lease up for good (agbossjs/agboss#520): released and `finished`, so no take
 * passes it again; a lease another instance took meanwhile (a later token) is kept.
 */
export const RETIRE = `UPDATE agboss_execution_leases SET released = 1, finished = 1, yielded = 0 ${OWN}`;

/** Runs `RELEASE` or `RETIRE` for `lease` (one statement). */
export const closedLease = async (
  database: Queryable,
  sql: string,
  lease: ExecutionLease,
): Promise<void> => {
  await changesOf(database, sql, heldBy(lease));
};
