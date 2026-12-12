import type { ExecutionLease, ExecutionTree } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { insertedUnlessDuplicate } from "../duplicate.js";
import { Flag, Whole } from "../rows.js";
import { inheritFence } from "../tree-fence.js";
import { LEASE_WHERE } from "./lease-rows.js";

/**
 * A cluster's lease mirrored into the tree's lease row (agbossjs/agboss#1321e): the row is locked
 * first, then written only above its token, or at it for the same holder not yet released; never
 * over a retired (`finished`) row. A row that is not there is inserted (a duplicate means another
 * instance inserted it meanwhile: the write is behind). The marks are not touched (they live on the
 * tree's fence row); the fence rises to the mirrored token when the sync is a reclaim under an
 * `Immediate` pause or a hold (`inheritFence`, in the same transaction, after the lease row).
 */

/** The lock of the mirrored row's read: a constant of its own, so the mutation shard drops it. */
const ROW_LOCK = "FOR UPDATE";

const MirrorRow = z.object({
  holder_instance_id: z.string(),
  token: Whole,
  released: Flag,
  finished: Flag,
});

export type MirrorRow = z.infer<typeof MirrorRow>;

const COLUMNS = "holder_instance_id, token, released, finished";

type TreeKey = Pick<ExecutionTree, "tenantId" | "rootExecutionId">;

/** The tree's lease row, read without a lock; `undefined` when there is none. */
export async function leaseRowOf(
  database: Queryable,
  tree: TreeKey,
): Promise<MirrorRow | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT ${COLUMNS} FROM agboss_execution_leases ${LEASE_WHERE}`,
    [tree.tenantId, tree.rootExecutionId],
  );
  return row === undefined ? undefined : MirrorRow.parse(row);
}

/** Whether the mirrored lease may be written over `row`. */
const isWritable = (row: MirrorRow, lease: ExecutionLease): boolean =>
  !row.finished &&
  (row.token < lease.token ||
    (row.token === lease.token &&
      row.holder_instance_id === lease.holderInstanceId &&
      !row.released));

const INSERT = `INSERT INTO agboss_execution_leases (tenant_id, root_execution_id, holder_instance_id, token,
    expires_at, released, yielded, superseded) VALUES (?, ?, ?, ?, ?, 0, 0, 0)`;

const OVERWRITE = `UPDATE agboss_execution_leases SET holder_instance_id = ?, token = ?, expires_at = ?,
    released = 0, yielded = 0, superseded = 0 ${LEASE_WHERE}`;

/** The mirrored write in the caller's transaction: `true` when the row now holds the cluster's lease. */
export async function mirroredWrite(
  client: Queryable,
  lease: ExecutionLease,
  write: { readonly expiresAt: number; readonly isReclaim: boolean },
): Promise<boolean> {
  const key = [lease.tenantId, lease.rootExecutionId] as const;
  const found = await firstRowOf(
    client,
    `SELECT ${COLUMNS} FROM agboss_execution_leases ${LEASE_WHERE} ${ROW_LOCK}`,
    key,
  );
  let written: boolean;
  if (found === undefined)
    written = await insertedUnlessDuplicate(client, INSERT, [
      ...key,
      lease.holderInstanceId,
      lease.token,
      write.expiresAt,
    ]);
  else {
    if (!isWritable(MirrorRow.parse(found), lease)) return false;
    await changesOf(client, OVERWRITE, [
      lease.holderInstanceId,
      lease.token,
      write.expiresAt,
      ...key,
    ]);
    written = true;
  }
  // a reclaim under an `Immediate` pause or a hold inherits the fence, in the lease's own transaction (#1341c, #1336)
  if (written && write.isReclaim) await inheritFence(client, lease, lease.token);
  return written;
}
