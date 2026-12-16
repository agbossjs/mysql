import {
  ExecutionHistoryRepository,
  Injectable,
  type ExecutionAnomalyMark,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
  type ExecutionSteerEntry,
} from "@agboss/core";
import {
  historyCursorOf,
  startedMillisecondsOf,
  type ExecutionHistorySearch,
  type Page,
} from "@agboss/core/stores";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, rowsOf, type Parameters } from "../connection/query.js";
import { historyRecordOf } from "./history/history-rows.js";
import { searchStatementOf } from "./history/history-search.js";
import { recordedHistorySteer } from "./history/history-steers.js";
import { DELETE_RUNNING, removedExpired, seedParametersOf } from "./history/history-statements.js";
import {
  appendFeedbackTo,
  compactBatch,
  markAnomalyOn,
  saveRecord,
} from "./history/history-writes.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_HISTORY_DATA_MAP } from "./data-maps/record-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";
import { anonymising, bindingKeyring } from "./actors/actor-members.js";
import { HISTORY_ACTORS } from "./actors/actor-tables.js";

const SELECT = "SELECT record FROM agboss_execution_history";

/** Oldest start first; one start: by tenant, then execution id, by code point (the columns are `utf8mb4_0900_bin`). */
const ORDER = "ORDER BY started_at, tenant_id, execution_id";

/** How many rows one compaction transaction rewrites: bounded locks and transaction size. */
const COMPACTION_BATCH = 200;

/**
 * `ExecutionHistoryRepository` on MySQL (agbossjs/agboss#483, #1030, #865): one row per kept root
 * execution, its record as JSON text beside the columns it is found, ordered and paged by — tenant,
 * execution, thread, start (UTC milliseconds, `started_at`), workflow, route signature (found by its
 * hash), status, the counts of its feedback and anomaly marks. A `Running` header row is written by
 * the first step's save. `query` is a keyset over `(started_at, tenant_id, execution_id)`, by code
 * point, with its filters in SQL on composite indexes: no `OFFSET`. `save` seeds and locks the row,
 * then keeps the stored row's feedback, anomalies, directives and first start (Decision 99);
 * `appendFeedback`, `markAnomaly` and `recordSteer` lock the row and write the record back; `compactPayloadsBefore` locks its
 * candidates (`FOR UPDATE SKIP LOCKED`) and rewrites each in the transaction that read it, so
 * feedback is never lost to a save or a compaction, in either order of each race. Every statement
 * runs at `READ COMMITTED`. Listed in `@Application({ providers })`.
 */
@Injectable({ deps: [MySqlConnection], effect: "writes-db" })
export class MySqlExecutionHistoryRepository extends ExecutionHistoryRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_HISTORY_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, EXECUTION_HISTORY_DATA_MAP);

  /** The key the write guard works under (agbossjs/agboss#1471). */
  readonly bindActorKeyring = bindingKeyring(() => this.connection);

  /** Replaces the actor in the kept pauses of the records, found by the `actor_ids` index. */
  readonly anonymiseActor = anonymising(() => this.connection, [HISTORY_ACTORS]);

  constructor(private readonly connection: MySqlConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async save(record: ExecutionHistoryRecord): Promise<void> {
    // a start that is no instant is a RangeError before any statement
    seedParametersOf(record, []);
    await this.connection.pool.inTransaction((client) => saveRecord(client, record));
  }

  appendFeedback(
    tenantId: string,
    executionId: string,
    entry: ExecutionFeedbackEntry,
  ): Promise<boolean> {
    return this.connection.pool.inTransaction((client) =>
      appendFeedbackTo(client, tenantId, executionId, entry),
    );
  }

  markAnomaly(tenantId: string, executionId: string, mark: ExecutionAnomalyMark): Promise<boolean> {
    return this.connection.pool.inTransaction((client) =>
      markAnomalyOn(client, tenantId, executionId, mark),
    );
  }

  /** Merges an operator's directive by its `steerId` into the row, locked (agbossjs/agboss#1529). */
  recordSteer(tenantId: string, executionId: string, entry: ExecutionSteerEntry): Promise<boolean> {
    return this.connection.pool.inTransaction((client) =>
      recordedHistorySteer(client, { tenantId, executionId }, entry),
    );
  }

  async compactPayloadsBefore(cutoff: Date, limit?: number): Promise<number> {
    // the contract's `limit` bounds the look: nothing at 0 or below, at most `limit` otherwise
    const bound = limit === undefined ? Number.POSITIVE_INFINITY : Math.floor(limit);
    let compacted = 0;
    while (compacted < bound) {
      const size = Math.min(COMPACTION_BATCH, bound - compacted);
      const batch = await this.connection.pool.inLongTransaction((client) =>
        compactBatch(client, cutoff, size),
      );
      compacted += batch;
      if (batch < size) break;
    }
    return compacted;
  }

  async deleteRunning(tenantId: string, executionId: string): Promise<boolean> {
    return (await changesOf(this.connection.pool, DELETE_RUNNING, [tenantId, executionId])) > 0;
  }

  async findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ExecutionHistoryRecord | undefined> {
    const [found] = await this.#where("tenant_id = ? AND execution_id = ?", [
      tenantId,
      executionId,
    ]);
    return found;
  }

  findAllByExecutionId(executionId: string): Promise<ExecutionHistoryRecord[]> {
    return this.#where("execution_id = ?", [executionId]);
  }

  findAllByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<ExecutionHistoryRecord[]> {
    return this.#where("tenant_id = ? AND thread_id = ?", [tenantId, threadId]);
  }

  async query(search: ExecutionHistorySearch): Promise<Page<ExecutionHistoryRecord>> {
    const statement = searchStatementOf(search);
    const rows = (await rowsOf(this.connection.pool, statement.sql, statement.parameters)).map(
      historyRecordOf,
    );
    const items = rows.slice(0, statement.limit);
    // the page's last item is where the next one starts, when there is a next one
    const last = rows.length > statement.limit ? items.at(-1) : undefined;
    return last === undefined
      ? { items }
      : {
          items,
          nextCursor: historyCursorOf({
            startedMilliseconds: startedMillisecondsOf(last.startedAt),
            tenantId: last.tenantId,
            executionId: last.executionId,
          }),
        };
  }

  /**
   * Removes the ended records that ended before `cutoff`; how many went (a running row has no end). One
   * transaction; each candidate removed by its whole primary key, so the sweep never waits for a record it
   * does not remove (`removedExpired`).
   */
  deleteExpired(cutoff: Date): Promise<number> {
    return this.connection.pool.inLongTransaction((client) =>
      removedExpired(client, cutoff.getTime()),
    );
  }

  /** The records whose row matches `condition`, oldest start first. */
  async #where(condition: string, parameters: Parameters): Promise<ExecutionHistoryRecord[]> {
    const rows = await rowsOf(
      this.connection.pool,
      `${SELECT} WHERE ${condition} ${ORDER}`,
      parameters,
    );
    return rows.map(historyRecordOf);
  }
}
