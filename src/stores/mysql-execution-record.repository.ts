import {
  ApplicationContext,
  Clock,
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  IdGenerator,
  Injectable,
  type BuildStore,
  type ErasureReach,
  type NewSummary,
  type NewThread,
  type NewTurn,
  type PauseAnswerRecord,
  type Summary,
  type ThreadStatusTransition,
  type Turn,
  type TurnOutcome,
} from "@agboss/core";
import {
  type EndedTree,
  type ExecutionRecordStatusQuery,
  type Page,
  type StatusContext,
} from "@agboss/core/stores";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { mysqlBuildStore } from "./builds/mysql-build-store.js";
import { completeRecord } from "./records/record-complete.js";
import { completeUnlessInterrupted } from "./records/record-interrupt.js";
import * as memories from "./records/record-memory.js";
import * as reads from "./records/record-reads.js";
import * as answers from "./records/pause-answers.js";
import { appendRecord } from "./records/record-writes.js";
import { appendRecordOnce } from "./records/record-append-once.js";
import { pruneThreadRecords } from "./records/record-prune.js";
import * as threads from "./records/record-threads.js";
import { reachedRuns } from "./records/record-reach.js";
import { deleteIdleThreads, newIdleCursors } from "./records/record-idle.js";
import { historyOf, statusForgotten } from "./status-log.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_RECORD_DATA_MAP } from "./data-maps/record-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";
import { anonymising, bindingKeyring } from "./actors/actor-members.js";
import { ANSWERS_ACTORS, TRANSITIONS_ACTORS } from "./actors/actor-tables.js";

/**
 * `ExecutionRecordRepository` on MySQL (#265 S30, #482): threads with their owners, one
 * record per execution in the order appended (`seq`), scores, memory summaries, config snapshots
 * and the permanent log of resolved pauses — so recovery on any instance finds the roots a dead
 * one left `running`, and `--thread` reads earlier turns. A status write is one transaction with its
 * thread's activity and history row; `completeIfStatus` is a compare-and-set. Times are the `Clock`'s, a new thread's id the `IdGenerator`'s (#313). Listed in
 * `@Application({ providers })` with `MySqlDriver`; subclassed through public tokens only:
 * `deps: [MySqlConnection, Clock, ApplicationContext, IdGenerator]`.
 */
@Injectable({
  deps: [MySqlConnection, Clock, ApplicationContext, IdGenerator],
  effect: "writes-db",
})
export class MySqlExecutionRecordRepository extends ExecutionRecordRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_RECORD_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, EXECUTION_RECORD_DATA_MAP);

  /** The key the write guard works under (agbossjs/agboss#1471). */
  readonly bindActorKeyring = bindingKeyring(() => this.connection);

  /** Replaces the actor in the pause answers and the thread status history, found by the `actor_ids` index. */
  readonly anonymiseActor = anonymising(
    () => this.connection,
    [ANSWERS_ACTORS, TRANSITIONS_ACTORS],
  );

  constructor(
    private readonly connection: MySqlConnection,
    private readonly clock: Clock,
    applicationContext: ApplicationContext,
    private readonly idGenerator: IdGenerator,
  ) {
    super();
    this.#builds = mysqlBuildStore(() => connection.pool, clock);
  }
  readonly #builds: BuildStore;
  /** Where the last look of each workflow's idle sweep stopped (agbossjs/agboss#1303c). */
  readonly #idleCursors = newIdleCursors();

  ping(): Promise<void> {
    return this.connection.ping();
  }

  /** The runs the scope reaches through the thread and record tables (agbossjs/agboss#1471): trees whose fence row has no keys. */
  reachOfScope(
    ...[scope, page]: Parameters<ErasureReach["reachOfScope"]>
  ): ReturnType<ErasureReach["reachOfScope"]> {
    return reachedRuns(this.connection.pool, scope, page);
  }

  /** A new thread (agbossjs/agboss#550, #613): see `createThreadOf`. */
  createThread(thread: NewThread): Promise<string> {
    return threads.createThreadOf(this.connection.pool, thread, {
      clock: this.clock,
      idGenerator: this.idGenerator,
    });
  }
  async hasThread(workflow: string, tenantId: string, threadId: string): Promise<boolean> {
    return (await this.threadOwner(workflow, tenantId, threadId)) !== undefined;
  }
  threadOwner(
    workflow: string,
    tenantId: string,
    threadId: string,
  ): Promise<{ readonly owner: string | undefined; readonly isSwept?: true } | undefined> {
    return threads.threadOwnerOf(this.connection.pool, workflow, tenantId, threadId);
  }
  append(record: NewTurn, context?: StatusContext): Promise<Turn> {
    return appendRecord(this.connection.pool, record, { now: this.clock.now(), context });
  }
  appendIfRunAbsent(
    record: NewTurn,
    context?: StatusContext,
  ): Promise<{ readonly turn: Turn; readonly isNew: boolean }> {
    return appendRecordOnce(this.connection.pool, record, { now: this.clock.now(), context });
  }
  pruneThreadTurns(
    ...args: Parameters<ExecutionRecordRepository["pruneThreadTurns"]>
  ): Promise<number> {
    return pruneThreadRecords(this.connection.pool, ...args);
  }
  async complete(id: string, outcome: TurnOutcome, context?: StatusContext): Promise<void> {
    await completeRecord(this.connection.pool, id, outcome, { now: this.clock.now(), context });
  }
  completeIfStatus(
    id: string,
    expected: ExecutionRecordStatus,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    return completeRecord(this.connection.pool, id, outcome, {
      now: this.clock.now(),
      expected,
      context,
    });
  }
  completeUnlessInterrupted(
    id: string,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    const write = { now: this.clock.now(), context };
    return completeUnlessInterrupted(this.connection.pool, id, outcome, write);
  }
  statusHistory(tenantId: string, threadId: string): Promise<readonly ThreadStatusTransition[]> {
    return historyOf(this.connection.pool, { tenantId, threadId });
  }
  forgetStatusHistory(tenantId: string, threadId: string): Promise<void> {
    return statusForgotten(this.connection.pool, { tenantId, threadId });
  }
  deleteIdleThreads(cutoffs: ReadonlyMap<string, Date>, isEnded: EndedTree): Promise<number> {
    return deleteIdleThreads(this.connection.pool, cutoffs, isEnded, this.#idleCursors);
  }
  lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]> {
    return reads.lastRecordsOf(this.connection.pool, tenantId, threadId, limit);
  }
  findByTenantIdAndRunId(tenantId: string, runId: string): Promise<Turn | undefined> {
    return reads.recordByRunIdOf(this.connection.pool, tenantId, runId);
  }
  byIds(ids: readonly string[]): Promise<Turn[]> {
    return reads.recordsByIds(this.connection.pool, ids);
  }
  findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    return reads.statusPageOf(this.connection.pool, query);
  }
  /** The snapshot and build store (agbossjs/agboss#1465): ranks, liveness, each execution's build. */
  get builds(): BuildStore {
    return this.#builds;
  }
  uncovered(tenantId: string, threadId: string, memory: string): Promise<Turn[]> {
    return memories.uncoveredRecords(this.connection.pool, tenantId, threadId, memory);
  }
  before(tenantId: string, threadId: string, turnId: string, limit: number): Promise<Turn[]> {
    return memories.recordsBefore(this.connection.pool, tenantId, threadId, turnId, limit);
  }
  turnNumber(tenantId: string, threadId: string, turnId: string): Promise<number> {
    return memories.turnNumberOf(this.connection.pool, tenantId, threadId, turnId);
  }
  addSummary(summary: NewSummary): Promise<Summary> {
    return memories.addSummary(this.connection.pool, summary, this.clock.now());
  }
  latestSummaries(
    tenantId: string,
    threadId: string,
    memory: string,
    limit: number,
  ): Promise<Summary[]> {
    return memories.latestSummariesOf(this.connection.pool, tenantId, threadId, memory, limit);
  }
  summaryCount(tenantId: string, threadId: string, memory: string): Promise<number> {
    return memories.summaryCountOf(this.connection.pool, tenantId, threadId, memory);
  }
  savePauseAnswer(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void> {
    return answers.savePauseAnswer(this.connection.pool, tenantId, rootExecutionId, answer);
  }
  markPauseAnswerNotTaken(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void> {
    return answers.markPauseAnswerNotTaken(this.connection.pool, tenantId, rootExecutionId, answer);
  }
  findPauseAnswersByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<PauseAnswerRecord[]> {
    return answers.pauseAnswersOf(this.connection.pool, tenantId, rootExecutionId);
  }
}
