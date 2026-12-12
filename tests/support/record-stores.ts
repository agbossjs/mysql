import {
  ApplicationContext,
  ExecutionRecordStatus,
  type NewTurn,
  type TurnOutcome,
  IdGenerator,
  type Clock,
  type HostContext,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { usd } from "@agboss/core/units";
import { afterAll } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlExecutionRecordRepository } from "../../src/stores/mysql-execution-record.repository.js";
import { onDatabase } from "./database.js";

/** The helpers of the execution-record store tests: a store on a pool of its own, raw statements, lock waits. */

/** An application context as the framework gives a store (`deps: [ApplicationContext]`). */
class TestApplicationContext extends ApplicationContext {
  readonly name = "mysql-test-application";
  readonly version = "1.0.0";
  readonly instanceId = "instance-1";
  readonly startedAt = new Date("2026-01-05T09:00:00.000Z");
  readonly profiles: ApplicationContext["profiles"] = ["test"];
  readonly host: HostContext = {
    hostname: "test-host",
    pid: 1,
    platform: "linux",
    runtimeVersion: "v22.13.0",
  };
}

/** A connection (a pool of its own) to `url`, ended after the file's tests. */
export function connectionTo(url: string, tablePrefix = ""): MySqlConnection {
  const connection = new MySqlConnection({ url, tablePrefix, poolSize: 4 });
  afterAll(() => connection.onDestroy());
  return connection;
}

/** Thread ids `thread-1`, `thread-2`, … */
export class CountingIdGenerator extends IdGenerator {
  #threads = 0;
  #executions = 0;

  newThreadId(): string {
    this.#threads += 1;
    return `thread-${String(this.#threads)}`;
  }

  newExecutionId(): string {
    this.#executions += 1;
    return `execution-${String(this.#executions)}`;
  }
}

/** The thread ids of a test file's record stores: one counter, so no two tests share a thread. */
const fileIds = new CountingIdGenerator();

/** The record store on a connection of its own (an application instance). */
export function recordsOn(
  url: string,
  clock: Clock = new VirtualClock(),
  ids: IdGenerator = fileIds,
): MySqlExecutionRecordRepository {
  return recordsWith(connectionTo(url), clock, ids);
}

/** The record store on a connection the test holds. */
export function recordsWith(
  connection: MySqlConnection,
  clock: Clock = new VirtualClock(),
  ids: IdGenerator = fileIds,
): MySqlExecutionRecordRepository {
  return new MySqlExecutionRecordRepository(connection, clock, new TestApplicationContext(), ids);
}

/** The rows of a `SELECT` run on its own connection. */
export async function rawRows(url: string, sql: string): Promise<Record<string, unknown>[]> {
  const [rows] = await onDatabase(url, [sql]);
  return rows as Record<string, unknown>[];
}

/** Statements run on their own connection (a fixture a store would not write). */
export async function raw(url: string, ...statements: string[]): Promise<void> {
  await onDatabase(url, statements);
}

/** How many lock waits the server shows now. */
async function lockWaits(url: string): Promise<number> {
  const [row] = await rawRows(url, "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits");
  return Number(row?.n);
}

/** Resolves once a lock wait is on the server; rejects after `attempts` looks (no timer: each look is a query). */
export async function lockWaitSeen(url: string, attempts = 2000): Promise<void> {
  for (let look = 0; look < attempts; look += 1) if ((await lockWaits(url)) > 0) return;
  throw new Error("no statement waited for a lock");
}

/** An outcome with `status`. */
export const outcomeOf = (
  status: ExecutionRecordStatus,
  fields: Partial<TurnOutcome> = {},
): TurnOutcome => ({
  replyWith: status === ExecutionRecordStatus.Answered ? "Done." : "",
  status,
  stopReason: "",
  route: ["start", "clerk"],
  steps: [{ agent: "clerk", content: "looked it up" }],
  costUsd: usd(0.01),
  ...fields,
});

/** A new record of `threadId`. */
export const recordOf = (
  threadId: string,
  status: ExecutionRecordStatus,
  fields: Partial<NewTurn> = {},
): NewTurn => ({
  ...outcomeOf(status),
  runId: "run-1",
  threadId,
  tenantId: "default",
  workflow: "desk-workflow",
  task: "where is order 7?",
  promptVersion: "p1",
  modelVersion: "m1",
  replayOf: null,
  configVersion: "1.0.0",
  configHash: "hash",
  ...fields,
});
