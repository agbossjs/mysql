import {
  type ActorRewriteRecord,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
  type ErasureStatus,
  type ScopedTreePage,
  type TreeKeys,
} from "@agboss/core";
import type { ExecutionIdentity, ExecutionTree } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { actorRewriteById } from "./erasure/erasure-actors.js";
import { claimedWithKeys } from "./erasure/erasure-claim.js";
import { underClaimLock } from "./erasure/erasure-locks.js";
import {
  cancelledErasure,
  claimedJob,
  erasureJobById,
  finishedJob,
  openedErasure,
  savedJobState,
  unfinishedJobs,
} from "./erasure/erasure-jobs.js";
import { markedErased, scopedTrees } from "./erasure/erasure-trees.js";
import { MySqlLeaseMarks } from "./mysql-lease-marks.repository.js";

/**
 * The erasure state of the lease store (agbossjs/agboss#1471, ADR-0037): the jobs and blocks of an
 * erasure, the claim of an execution id that refuses a blocked or erased tree, the trees a scope
 * reaches and `erased_at` of a tree's fence row (`erasure/`). The base of
 * `MySqlExecutionLeaseRepository`. Every write is one transaction; `markErased` is a transaction of
 * the tree's fence row alone (decision 85).
 */
export abstract class MySqlErasureLeases extends MySqlLeaseMarks {
  async claimExecutionId(identity: ExecutionIdentity): Promise<boolean> {
    return underClaimLock(this.connection.pool, identity.tenantId, (session) =>
      claimedWithKeys(session, identity),
    );
  }

  openErasure(request: ErasureOpen): Promise<ErasureJob> {
    const now = this.clock.now().getTime();
    return this.connection.pool.inTransaction((session) => openedErasure(session, request, now));
  }

  actorRewriteOf(
    tenantId: string,
    lookupHashes: readonly string[],
  ): Promise<ActorRewriteRecord | undefined> {
    return actorRewriteById(this.connection.pool, tenantId, lookupHashes);
  }

  erasureJobOf(jobId: string): Promise<ErasureJob | undefined> {
    return erasureJobById(this.connection.pool, jobId);
  }

  unfinishedErasures(limit: number): Promise<readonly ErasureJob[]> {
    return unfinishedJobs(this.connection.pool, limit);
  }

  claimErasure(jobId: string, duration: Milliseconds): Promise<ErasureJob | undefined> {
    const now = this.clock.now().getTime();
    return this.connection.pool.inTransaction((session) =>
      claimedJob(session, jobId, { now, duration }),
    );
  }

  saveErasureState(
    job: ErasureJob,
    next: { readonly status: ErasureStatus; readonly state: string },
    duration: Milliseconds,
  ): Promise<boolean> {
    const now = this.clock.now().getTime();
    return savedJobState(this.connection.pool, job, next, { now, duration });
  }

  finishErasure(job: ErasureJob, report: string): Promise<boolean> {
    return this.connection.pool.inTransaction((session) => finishedJob(session, job, report));
  }

  cancelErasure(jobId: string): Promise<ErasureCancelOutcome> {
    return this.connection.pool.inTransaction((session) => cancelledErasure(session, jobId));
  }

  treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return scopedTrees(this.connection.pool, scope, page);
  }

  markErased(tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">): Promise<boolean> {
    return this.connection.pool.inTransaction((session) => markedErased(session, tree));
  }
}
