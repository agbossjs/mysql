import {
  ApplicationContext,
  Clock,
  ExecutionRecordStatus,
  Injectable,
  Logger,
  RootExecutionQueueRepository,
  type DataMap,
  type EnqueueRootOutcome,
  type QueuedRootExecution,
  type RootExecutionQueueCounts,
  type RunningRootPage,
} from "@agboss/core";
import { z } from "zod";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, firstRowOf, type Queryable } from "../connection/query.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "./data-maps/root-queue-map.js";
import { erasingOn } from "./erasure/erase-by-map.js";
import { finishedRootQueue } from "./erasure/erase-late.js";
import { holdingOn } from "./erasure/holds-data.js";
import {
  eligibleClause,
  unreadClauseWithWaiting,
  type CodecBlocked,
  type RootClaimCodecs,
  type RootClaimEligibility,
} from "./root-queue/root-claims.js";
import {
  codecBlockedOf,
  deletedExpiredBefore,
  releasedForExperiment,
  runningPageOf,
} from "./root-queue/root-reads.js";
import { BY_KEY, countsOf, DEPTH, rootOf } from "./root-queue/root-rows.js";
import { savedRoot } from "./root-queue/root-save.js";
import { withdrawnOfThread, withdrawnRoot } from "./root-queue/root-withdraw.js";

const Chosen = z.object({ tenant_id: z.string(), execution_id: z.string() });

/** The claim's row lock, and its pass over a row another claimer holds locked (never waited for). Constants of their own, so the mutation shard drops each. */
const SKIP_LOCKED = "SKIP LOCKED";
const ROW_LOCK = `FOR UPDATE ${SKIP_LOCKED}`;

/** The mark of a claim of the chosen row: running, for this instance (values: instance, time, then the row's key). */
const MARK_CLAIMED = `UPDATE agboss_root_execution_queue SET status = 'running', instance_id = ?, claimed_at = ?
  WHERE tenant_id = ? AND execution_id = ?`;

/** A claim that is still the claim made at a time, put back (`requeueIfClaimed`) or ended (`completeIfClaimed`). */
const REQUEUE = `UPDATE agboss_root_execution_queue SET status = 'queued', instance_id = NULL, claimed_at = NULL
  WHERE tenant_id = ? AND execution_id = ? AND status = 'running' AND claimed_at = ?`;
const END_CLAIM = `UPDATE agboss_root_execution_queue SET status = ?, ended_at = ?
  WHERE tenant_id = ? AND execution_id = ? AND status = 'running' AND claimed_at = ?`;
const END_OWN = `UPDATE agboss_root_execution_queue SET status = ?, ended_at = ?
  WHERE tenant_id = ? AND execution_id = ? AND status = 'running' AND instance_id = ?`;

/**
 * `RootExecutionQueueRepository` on MySQL (agbossjs/agboss#1614, ADR-0045; agbossjs/mysql#10): one row per root accepted by
 * `app.enqueue`. A claim is one transaction at `READ COMMITTED`: `SELECT … FOR UPDATE SKIP LOCKED LIMIT 1` chooses the
 * longest-waiting row — passing over one another instance is claiming, never waiting for it — and an `UPDATE` of exactly that
 * row marks it, so of two instances exactly one claims a root. A business key is a unique key of the table, decided in the
 * transaction that saves the row. MySQL has no `LISTEN`: there is no `watchQueued`, the roots are claimed at the sweep (a
 * polling floor). Times are the framework clock's. Listed in `@Application({ providers })` with the `MySqlDriver`.
 */
@Injectable({ deps: [MySqlConnection, Clock, ApplicationContext, Logger], effect: "writes-db" })
export class MySqlRootExecutionQueueRepository extends RootExecutionQueueRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = ROOT_EXECUTION_QUEUE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471): a keyed row is tombstoned, any other deleted. */
  readonly eraseData = erasingOn(() => this.connection.pool, ROOT_EXECUTION_QUEUE_DATA_MAP);

  /** Whether the table still holds data of an ended tree (agbossjs/agboss#1689): its data map's keys, one read each. */
  readonly holdsDataOf = holdingOn(() => this.connection.pool, ROOT_EXECUTION_QUEUE_DATA_MAP);

  constructor(
    private readonly connection: MySqlConnection,
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
    private readonly logger: Logger,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome> {
    const now = this.clock.now().getTime();
    return this.connection.pool.inTransaction((client) => savedRoot(client, root, now));
  }

  async findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined> {
    const row = await firstRowOf(this.connection.pool, BY_KEY, [tenantId, executionId]);
    return row === undefined ? undefined : rootOf(row);
  }

  claimNextQueued(
    eligibility?: RootClaimEligibility,
    codecs?: RootClaimCodecs,
  ): Promise<QueuedRootExecution | undefined> {
    const eligible = eligibleClause(eligibility);
    const skipped = codecs === undefined ? undefined : unreadClauseWithWaiting(codecs, "q");
    const { instanceId } = this.applicationContext;
    return this.connection.pool.inTransaction(async (client) => {
      const chosen = await firstRowOf(
        client,
        `SELECT tenant_id, execution_id FROM agboss_root_execution_queue q
         WHERE status = 'queued' AND erased = 0${eligible.sql}${
           skipped === undefined ? "" : ` AND NOT ${skipped.sql}`
         } ORDER BY queued_at, execution_id LIMIT 1 ${ROW_LOCK}`,
        [...eligible.values, ...(skipped?.values ?? [])],
      );
      if (chosen === undefined) return undefined;
      const { tenant_id: tenantId, execution_id: executionId } = Chosen.parse(chosen);
      await changesOf(client, MARK_CLAIMED, [
        instanceId,
        this.clock.now().getTime(),
        tenantId,
        executionId,
      ]);
      return this.#read(client, tenantId, executionId);
    });
  }

  override async codecBlocked(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked> {
    return codecBlockedOf(this.connection.pool, codecs, limit);
  }

  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    return this.#updated(REQUEUE, [tenantId, executionId, claimedAt.getTime()]);
  }

  completeIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    const ended = this.clock.now().getTime();
    return this.#updated(END_CLAIM, [status, ended, tenantId, executionId, claimedAt.getTime()]);
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    const ended = this.clock.now().getTime();
    const { instanceId } = this.applicationContext;
    return this.#updated(END_OWN, [status, ended, tenantId, executionId, instanceId]);
  }

  /** `true` when `sql` matched exactly one row. */
  async #updated(sql: string, parameters: readonly unknown[]): Promise<boolean> {
    return (await changesOf(this.connection.pool, sql, parameters)) === 1;
  }

  withdrawQueuedByThread(
    tenantId: string,
    threadId: string,
  ): Promise<readonly QueuedRootExecution[]> {
    const at = this.clock.now().getTime();
    return this.connection.pool.inTransaction((client) =>
      withdrawnOfThread(client, at, { tenantId, threadId }),
    );
  }

  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    const at = this.clock.now().getTime();
    return this.connection.pool.inTransaction((client) =>
      withdrawnRoot(client, at, { tenantId, executionId }),
    );
  }

  releasePinnedBuildForExperiment(experimentId: string): Promise<number> {
    return this.connection.pool.inTransaction((client) =>
      releasedForExperiment(client, experimentId),
    );
  }

  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    return runningPageOf(this.connection.pool, limit, after);
  }

  /** The sweep: first what an older version's erasure left here (`erase-late.ts`), whatever the cutoff; then the expired rows. */
  async deleteExpiredBefore(cutoff: Date): Promise<number> {
    const late = await finishedRootQueue(this.connection.pool, this.logger, this.clock);
    return late + (await deletedExpiredBefore(this.connection.pool, cutoff));
  }

  async countByStatus(): Promise<RootExecutionQueueCounts> {
    return countsOf(await firstRowOf(this.connection.pool, DEPTH, []));
  }

  /** The row just marked, read in the claim's transaction. */
  async #read(
    client: Queryable,
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution> {
    return rootOf(await firstRowOf(client, BY_KEY, [tenantId, executionId]));
  }
}
