import {
  Clock,
  PausedExecutionRepository,
  type PausedExecution,
  type PauseRecord,
} from "@agboss/core";
import { z } from "zod";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { ActorShape } from "@agboss/core/stores";
import { changesOf, firstRowOf } from "../connection/query.js";
import { guardedValue } from "./actors/mysql-actors.js";
import { jsonOf } from "./rows.js";
import { pausedRunJsonOf, pausedRunOfJson } from "./framework-json.js";
import { assertPausedRunInstants } from "./paused/pause-instants.js";
import { PauseRows, recordOfRow } from "./paused/pause-rows.js";

const PausedRow = z.object({
  thread_id: z.string(),
  run_id: z.string(),
  run: z.string(),
  workflow_version: z.string(),
  config_hash: z.string(),
});

/**
 * What a run saved again takes of the new save besides the run: the versions it pauses under and the
 * time. A constant of its own, so the mutation shard drops it (agbossjs/agboss#1302). The assignments run left
 * to right on the row being updated; none of them reads another's new value.
 */
const VERSIONED =
  ", workflow_version = incoming.workflow_version, config_hash = incoming.config_hash, paused_at = incoming.paused_at";

/**
 * The first layer of `MySqlPausedExecutionRepository`: one row per thread of a tenant — the
 * paused run and the versions it paused under — and the reads of a pause. The statements of the
 * pauses are in `paused/`; the connection and the clock are what the leaf class is given.
 */
export abstract class MySqlPausedRunRepository extends PausedExecutionRepository {
  constructor(
    protected readonly connection: MySqlConnection,
    private readonly clock: Clock,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async findByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<PausedExecution | undefined> {
    const row = await firstRowOf(
      this.connection.pool,
      `SELECT thread_id, run_id, run, workflow_version, config_hash FROM agboss_paused_executions
       WHERE tenant_id = ? AND thread_id = ?`,
      [tenantId, threadId],
    );
    if (row === undefined) return undefined;
    const stored = PausedRow.parse(row);
    return {
      run: pausedRunOfJson(stored.run, { threadId: stored.thread_id, runId: stored.run_id }),
      workflowVersion: stored.workflow_version,
      configHash: stored.config_hash,
    };
  }

  /**
   * One transaction: the run through the actor write guard (agbossjs/agboss#1471), then one statement — the thread's row
   * inserted, or its run, its `actor_ids` and versions replaced by the later save.
   */
  async save(paused: PausedExecution): Promise<void> {
    const { run } = paused;
    assertPausedRunInstants(run);
    await this.connection.pool.inTransaction(async (session) => {
      const guarded = await guardedValue(session, run.tenantId, ActorShape.PausedRun, run);
      await changesOf(
        session,
        `INSERT INTO agboss_paused_executions
           (tenant_id, thread_id, run_id, run, workflow_version, config_hash, paused_at, actor_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) AS incoming
         ON DUPLICATE KEY UPDATE run_id = incoming.run_id, run = incoming.run,
           actor_ids = incoming.actor_ids ${VERSIONED}`,
        [
          ...[run.tenantId, run.threadId, run.runId, pausedRunJsonOf(guarded.value)],
          ...[paused.workflowVersion, paused.configHash, this.clock.now().getTime()],
          jsonOf(guarded.ids),
        ],
      );
    });
  }

  async deleteByTenantIdAndThreadId(tenantId: string, threadId: string): Promise<void> {
    await changesOf(
      this.connection.pool,
      "DELETE FROM agboss_paused_executions WHERE tenant_id = ? AND thread_id = ?",
      [tenantId, threadId],
    );
  }

  /** One statement: a run saved since (another `run_id`) is never removed (I13). */
  async deleteByTenantIdAndThreadIdAndRunId(
    tenantId: string,
    threadId: string,
    runId: string,
  ): Promise<void> {
    await changesOf(
      this.connection.pool,
      `DELETE FROM agboss_paused_executions
       WHERE tenant_id = ? AND thread_id = ? AND run_id = ?`,
      [tenantId, threadId, runId],
    );
  }

  findOrCreateByStepKey(pause: PauseRecord): Promise<PauseRecord> {
    return new PauseRows(this.connection.pool).findOrCreate(pause);
  }

  findByTenantIdAndPauseId(tenantId: string, pauseId: string): Promise<PauseRecord | undefined> {
    return new PauseRows(this.connection.pool).findById(tenantId, pauseId);
  }

  findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly PauseRecord[]> {
    return new PauseRows(this.connection.pool).findAllByRoot(tenantId, rootExecutionId);
  }

  async findByTenantIdAndRootExecutionIdAndStepKey(
    tenantId: string,
    rootExecutionId: string,
    stepKey: string,
  ): Promise<PauseRecord | undefined> {
    const row = await new PauseRows(this.connection.pool).findByStepKey(
      tenantId,
      rootExecutionId,
      stepKey,
    );
    return row === undefined ? undefined : recordOfRow(row);
  }

  markTakenByTenantIdAndPauseId(tenantId: string, pauseId: string): Promise<void> {
    return new PauseRows(this.connection.pool).markTaken(tenantId, pauseId);
  }
}
