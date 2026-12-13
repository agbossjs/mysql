import type {
  ExecutionTree,
  PendingSteer,
  SteerClaim,
  SteerRecorded,
  SteerRecording,
} from "@agboss/core";
import { underClaimLock } from "./erasure/erasure-locks.js";
import { MySqlErasureLeases } from "./mysql-erasure-leases.repository.js";
import { claimedSteer, clearedSteer, pendingSteerOn, recordedSteer } from "./steer-fence.js";

/**
 * An operator's pending directive on the tree's fence row (agbossjs/agboss#1529, `steer-fence.ts`):
 * each write one transaction with its checks under the row's lock — a recording under the tenant's
 * shared erasure lock too — the base of `MySqlExecutionLeaseRepository`.
 */
export abstract class MySqlSteerLeases extends MySqlErasureLeases {
  /** Records the directive under the tenant's erasure lock and the row's lock, with its status-history row. */
  recordSteer(tree: ExecutionTree, recording: SteerRecording): Promise<SteerRecorded> {
    const at = this.clock.now();
    return underClaimLock(this.connection.pool, tree.tenantId, (session) =>
      recordedSteer(session, tree, recording, at),
    );
  }

  /** The tree's directive, claimed or not (a plain read). */
  pendingSteerOf(tree: ExecutionTree): Promise<PendingSteer | undefined> {
    return pendingSteerOn(this.connection.pool, tree);
  }

  /** Claims the directive for one call key, once: a compare-and-set under the row's lock. */
  claimSteer(
    tree: ExecutionTree,
    steerId: string,
    claimKey: string,
  ): Promise<SteerClaim | undefined> {
    return this.connection.pool.inTransaction((session) =>
      claimedSteer(session, tree, steerId, claimKey),
    );
  }

  /** Clears the directive while it is still `steerId`, under the row's lock. */
  clearSteer(tree: ExecutionTree, steerId: string): Promise<PendingSteer | undefined> {
    return this.connection.pool.inTransaction((session) => clearedSteer(session, tree, steerId));
  }
}
