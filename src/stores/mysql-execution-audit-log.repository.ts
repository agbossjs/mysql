import {
  ExecutionAuditLogRepository,
  Injectable,
  type EndedTree,
  type ExecutionAuditEventRecord,
} from "@agboss/core";
import { z } from "zod";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, rowsOf } from "../connection/query.js";
import { auditEventOf } from "./audit-log/audit-event-rows.js";
import { jsonOf } from "./rows.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_AUDIT_LOG_DATA_MAP } from "./data-maps/record-maps.js";

const TreeRow = z.object({ tenant_id: z.string(), root_execution_id: z.string() });

/**
 * `ExecutionAuditLogRepository` on MySQL (#501, #482): the append-only audit log, one row per
 * takeover, hand-over, fenced effect call or outbound call move (agbossjs/agboss#505) — its record
 * as JSON text beside the columns it is found by. `save` is one `INSERT` (rows are never changed);
 * a tree's rows are read oldest first by `occurred_at`, rows of one moment by their identity `id`
 * (`AUTO_INCREMENT`), the order they were inserted in whichever instance saved them. The sweep's
 * `deleteExpired` is one `DELETE` per ended tree on the `Clock`'s cutoff, passed as a parameter.
 * Every statement runs alone at `READ COMMITTED`. Listed in `@Application({ providers })` with a
 * `MySqlDriver` database; `app.auditLogOf` reads it.
 */
@Injectable({ deps: [MySqlConnection], effect: "writes-db" })
export class MySqlExecutionAuditLogRepository extends ExecutionAuditLogRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_AUDIT_LOG_DATA_MAP;

  constructor(private readonly connection: MySqlConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async save(record: ExecutionAuditEventRecord): Promise<void> {
    await changesOf(
      this.connection.pool,
      `INSERT INTO agboss_execution_lease_events (tenant_id, root_execution_id, occurred_at, record)
       VALUES (?, ?, ?, ?)`,
      [
        record.tenantId,
        record.rootExecutionId,
        new Date(record.occurredAt).getTime(),
        jsonOf(record),
      ],
    );
  }

  async findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly ExecutionAuditEventRecord[]> {
    const rows = await rowsOf(
      this.connection.pool,
      `SELECT record FROM agboss_execution_lease_events
       WHERE tenant_id = ? AND root_execution_id = ? ORDER BY occurred_at, id`,
      [tenantId, rootExecutionId],
    );
    return rows.map(auditEventOf);
  }

  /**
   * Removes the audit rows older than `cutoff` — of an ended tree only (#1321b: the log of a live
   * tree is never swept), asked once per tree before its rows go. How many went.
   */
  async deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    const trees = await rowsOf(
      this.connection.pool,
      `SELECT DISTINCT tenant_id, root_execution_id FROM agboss_execution_lease_events
       WHERE occurred_at < ?`,
      [cutoff.getTime()],
    );
    let removed = 0;
    for (const row of trees) {
      const { tenant_id: tenantId, root_execution_id: rootExecutionId } = TreeRow.parse(row);
      // an ended tree stays ended: asked before its rows go
      if (!(await isEnded({ tenantId, rootExecutionId }))) continue;
      removed += await this.connection.pool.inLongTransaction((client) =>
        changesOf(
          client,
          `DELETE FROM agboss_execution_lease_events
           WHERE tenant_id = ? AND root_execution_id = ? AND occurred_at < ?`,
          [tenantId, rootExecutionId, cutoff.getTime()],
        ),
      );
    }
    return removed;
  }
}
