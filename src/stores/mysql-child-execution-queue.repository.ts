import {
  ApplicationContext,
  ChildExecutionQueueRepository,
  ChildPlacement,
  Clock,
  Injectable,
  type ChildClaimEligibility,
  type ChildExecutionEnd,
  type ChildExecutionQueueCounts,
  type QueuedChildExecution,
} from "@agboss/core";
import { z } from "zod";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../connection/query.js";
import { checkTreeNotErased } from "./cancel-fence.js";
import {
  BY_KEY,
  childOf,
  choiceOf,
  CHOSEN,
  DEPTH,
  DepthRow,
  eligibleOf,
  MARK_CLAIMED,
} from "./child-queue/child-queue-sql.js";
import { saveChild } from "./child-queue/child-queue-save.js";
import type { DataMap } from "@agboss/core";
import { CHILD_EXECUTION_QUEUE_DATA_MAP } from "./data-maps/service-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

const Chosen = z.object({ tenant_id: z.string(), execution_id: z.string() });

/**
 * `ChildExecutionQueueRepository` on MySQL (#333 PR 2, #482; agbossjs/mysql#2): one row per child queued with
 * `ChildPlacement.AnyInstance`. A claim is one transaction at `READ COMMITTED`: `SELECT … FOR UPDATE SKIP LOCKED
 * LIMIT 1` chooses the child — passing over a row another instance is claiming, never waiting for it — and an
 * `UPDATE` of exactly that row marks it, so of two instances exactly one claims a child and neither waits on the
 * other's. A completion is one `UPDATE` matching this instance's running row. Times are the framework clock's.
 * MySQL has no `LISTEN`: there is no `watchQueued`, the children are claimed at the sweep. Listed in
 * `@Application({ providers })` with the `MySqlDriver`.
 */
@Injectable({ deps: [MySqlConnection, Clock, ApplicationContext], effect: "writes-db" })
export class MySqlChildExecutionQueueRepository extends ChildExecutionQueueRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = CHILD_EXECUTION_QUEUE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, CHILD_EXECUTION_QUEUE_DATA_MAP);

  constructor(
    private readonly connection: MySqlConnection,
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async saveIfAbsent(child: QueuedChildExecution): Promise<boolean> {
    // an erased tree refuses the write, read in the write's own transaction (agbossjs/agboss#1471, decision 25)
    return this.connection.pool.inTransaction(async (client) => {
      await checkTreeNotErased(client, child, "saveQueuedChild");
      return saveChild(client, child);
    });
  }

  async findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined> {
    const row = await firstRowOf(this.connection.pool, BY_KEY, [tenantId, executionId]);
    return row === undefined ? undefined : childOf(row);
  }

  async claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined> {
    const eligible = eligibleOf(eligibility);
    const { instanceId } = this.applicationContext;
    return this.connection.pool.inTransaction(async (client) => {
      const chosen = await firstRowOf(client, choiceOf(eligible.sql), [
        instanceId,
        ...eligible.parameters,
      ]);
      if (chosen === undefined) return undefined;
      const { tenant_id: tenantId, execution_id: executionId } = Chosen.parse(chosen);
      await changesOf(client, `${MARK_CLAIMED} ${CHOSEN}`, [
        instanceId,
        this.clock.now().getTime(),
        tenantId,
        executionId,
      ]);
      return this.#read(client, tenantId, executionId);
    });
  }

  /** The queued `IsolatedWorker` children, the deepest first, then the longest waiting. */
  async findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
  ): Promise<readonly QueuedChildExecution[]> {
    const eligible = eligibleOf(eligibility);
    const rows = await rowsOf(
      this.connection.pool,
      `SELECT * FROM agboss_child_execution_queue WHERE status = 'queued' AND placement = ? ${eligible.sql}
       ORDER BY depth DESC, queued_at LIMIT ?`,
      [ChildPlacement.IsolatedWorker, ...eligible.parameters, limit],
    );
    return rows.map(childOf);
  }

  /** The targeted claim: one child, `Queued` and `IsolatedWorker`, one `UPDATE` of its row, read back in its transaction. */
  async claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined> {
    const eligible = eligibleOf(eligibility);
    return this.connection.pool.inTransaction(async (client) => {
      const claimed = await changesOf(
        client,
        `${MARK_CLAIMED} ${CHOSEN} AND status = 'queued' AND placement = ? ${eligible.sql}`,
        [
          this.applicationContext.instanceId,
          this.clock.now().getTime(),
          tenantId,
          executionId,
          ChildPlacement.IsolatedWorker,
          ...eligible.parameters,
        ],
      );
      return claimed === 1 ? this.#read(client, tenantId, executionId) : undefined;
    });
  }

  /** Withdraws a child still `Queued`: a claim and a withdrawal of one row never both win. */
  async withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
  ): Promise<boolean> {
    const removed = await changesOf(
      this.connection.pool,
      `DELETE FROM agboss_child_execution_queue
       WHERE tenant_id = ? AND execution_id = ? AND status = 'queued'`,
      [tenantId, executionId],
    );
    return removed === 1;
  }

  async completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    end: ChildExecutionEnd,
  ): Promise<boolean> {
    const completed = await changesOf(
      this.connection.pool,
      `UPDATE agboss_child_execution_queue SET status = ?, ended_at = ?, failure = ?
       WHERE tenant_id = ? AND execution_id = ? AND status = 'running' AND instance_id = ?`,
      [
        end.status,
        this.clock.now().getTime(),
        end.failure ?? null,
        tenantId,
        executionId,
        this.applicationContext.instanceId,
      ],
    );
    return completed === 1;
  }

  async deleteAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<void> {
    await changesOf(
      this.connection.pool,
      "DELETE FROM agboss_child_execution_queue WHERE tenant_id = ? AND root_execution_id = ?",
      [tenantId, rootExecutionId],
    );
  }

  async countByStatus(): Promise<ChildExecutionQueueCounts> {
    const { queued, running, oldest } = DepthRow.parse(
      await firstRowOf(this.connection.pool, DEPTH, []),
    );
    return { queued, running, oldestQueuedAt: oldest ?? undefined };
  }

  /** The row just marked, read in the claim's transaction. */
  async #read(
    client: Queryable,
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution> {
    return childOf(await firstRowOf(client, BY_KEY, [tenantId, executionId]));
  }
}
