import {
  CLUSTER_LEASE_EXPIRY,
  ClusterLeaseSyncOutcome,
  ExecutionLeaseRepository,
  MirroredLeaseState,
  type CancelRequestArgs,
  type ClusterLeaseMirror,
  type ClusterLeaseTake,
  type ClusterLeaseSync,
  type ExecutionLease,
  type ExecutionTree,
  type MirroredLease,
} from "@agboss/core/stores";
import type {
  FrameworkHold,
  FrameworkHoldRequest,
  HeldTreePage,
  HeldTreeQuery,
  InterruptMode,
  NewStatusTransition,
  PauseMarks,
  PauseRequest,
  StopMark,
  StoreClock,
  TreeMarks,
} from "@agboss/core";
import type { MySqlConnection } from "../connection/mysql-connection.js";
import { markCancel } from "./cancel-fence.js";
import { clearHold, heldTreesOf, latchHoldLift, raiseHold } from "./framework-hold.js";
import { liftPause, markPause, markStop, marksOf, pauseMarksOf, stopOf } from "./lease-marks.js";
import { leaseRowOf, mirroredWrite } from "./leases/mirror-sync.js";
import { storeNowOf } from "./store-time.js";

/**
 * The part of the lease store that keeps the tree's marks and mirrors a cluster's lease
 * (agbossjs/agboss#1321e, #1341): the base of `MySqlExecutionLeaseRepository`. Each mark is one
 * transaction with its history row; the row is the authority (D6).
 */
export abstract class MySqlLeaseMarks
  extends ExecutionLeaseRepository
  implements ClusterLeaseMirror
{
  constructor(
    protected readonly connection: MySqlConnection,
    protected readonly clock: StoreClock,
  ) {
    super();
  }

  /**
   * Writes the cluster's lease into the tree's row, its row locked first: only above the row's token,
   * or at it for the same holder not yet released; never over a retired (`finished`) row. The fence
   * rises to the mirrored token when the sync is a reclaim under an `Immediate` pause or a hold.
   */
  async syncClusterLease(
    lease: ExecutionLease,
    take?: ClusterLeaseTake,
  ): Promise<ClusterLeaseSync> {
    const written = await this.connection.pool.inTransaction((session) =>
      mirroredWrite(session, lease, {
        expiresAt: CLUSTER_LEASE_EXPIRY.getTime(),
        isReclaim: take?.isReclaim === true,
      }),
    );
    if (written) return { outcome: ClusterLeaseSyncOutcome.Synced };
    const stored = await leaseRowOf(this.connection.pool, lease);
    if (stored?.finished === true) return { outcome: ClusterLeaseSyncOutcome.Retired };
    return { outcome: ClusterLeaseSyncOutcome.Behind, rowToken: stored?.token ?? lease.token };
  }

  async endClusterLease(
    lease: ExecutionLease,
    end: { readonly isRetired: boolean },
  ): Promise<void> {
    await (end.isRetired ? this.retire(lease) : this.release(lease));
  }

  async mirroredLeaseOf(tree: ExecutionTree): Promise<MirroredLease | undefined> {
    const row = await leaseRowOf(this.connection.pool, tree);
    if (row === undefined) return undefined;
    let state = MirroredLeaseState.Held;
    if (row.finished) state = MirroredLeaseState.Retired;
    else if (row.released) state = MirroredLeaseState.Released;
    return { token: row.token, holderInstanceId: row.holder_instance_id, state };
  }

  requestCancel(...[tree, transition, options]: CancelRequestArgs): Promise<boolean> {
    const write = {
      ...{ now: storeNowOf(this.clock), at: this.clock.now(), transition },
      expectedHoldEpoch: options?.expectedHoldEpoch,
    };
    return this.connection.pool.inTransaction((session) => markCancel(session, tree, write));
  }

  isCancelRequested(tree: ExecutionTree): Promise<boolean> {
    return marksOf(this.connection.pool, tree).then((marks) => marks.isCancelRequested);
  }

  requestStop(
    tree: ExecutionTree,
    mode: InterruptMode,
    transition?: NewStatusTransition,
  ): Promise<void> {
    const write = { mode, now: storeNowOf(this.clock), at: this.clock.now(), transition };
    return this.connection.pool.inTransaction((session) => markStop(session, tree, write));
  }

  stopOf(tree: ExecutionTree): Promise<StopMark | undefined> {
    return stopOf(this.connection.pool, tree);
  }

  override markedOf(tree: ExecutionTree): Promise<TreeMarks> {
    return marksOf(this.connection.pool, tree);
  }

  requestPause(
    tree: ExecutionTree,
    request: PauseRequest,
    transition?: NewStatusTransition,
  ): Promise<void> {
    const write = { request, now: storeNowOf(this.clock), at: this.clock.now(), transition };
    return this.connection.pool.inTransaction((session) => markPause(session, tree, write));
  }

  unpause(tree: ExecutionTree, transition?: NewStatusTransition): Promise<void> {
    const write = { now: storeNowOf(this.clock), at: this.clock.now(), transition };
    return this.connection.pool.inTransaction((session) => liftPause(session, tree, write));
  }

  pauseOf(tree: ExecutionTree): Promise<PauseMarks> {
    return pauseMarksOf(this.connection.pool, tree);
  }

  raiseFrameworkHold(
    tree: ExecutionTree,
    request: FrameworkHoldRequest,
    transition?: NewStatusTransition,
  ): Promise<FrameworkHold> {
    const write = { request, now: storeNowOf(this.clock), at: this.clock.now(), transition };
    return this.connection.pool.inTransaction((session) => raiseHold(session, tree, write));
  }

  latchHoldLift(tree: ExecutionTree): Promise<FrameworkHold | undefined> {
    const now = storeNowOf(this.clock);
    return this.connection.pool.inTransaction((session) => latchHoldLift(session, tree, now));
  }

  clearFrameworkHold(tree: ExecutionTree, transition?: NewStatusTransition): Promise<void> {
    const write = { now: storeNowOf(this.clock), at: this.clock.now(), transition };
    return this.connection.pool.inTransaction((session) => clearHold(session, tree, write));
  }

  listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage> {
    return heldTreesOf(this.connection.pool, query);
  }
}
