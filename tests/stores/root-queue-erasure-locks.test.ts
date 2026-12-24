/**
 * agbossjs/mysql#10 — an erasure and a withdrawal of one thread lock the same queued roots. The erasure writes the roots with no business key
 * first and the keyed ones after them, the withdrawal goes by its own order: with no order of locks between them the two could
 * each hold a row the other waits for. Here the first row of the withdrawal's order is held, and the erasure must wait for it
 * with none of the others locked.
 */
import {
  ErasureKind,
  ExecutionRecordStatus,
  type ErasureTarget,
  type QueuedRootExecution,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { firstRowOf } from "../../src/connection/query.js";
import { MySqlRootExecutionQueueRepository } from "../../src/stores/mysql-root-execution-queue.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/record-stores.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { blockedBy } from "./queue-lock-support.js";

const database = testDatabase();

const rootOf = (
  executionId: string,
  fields: Partial<QueuedRootExecution>,
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "w",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "secret",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
  ...fields,
});
const KEYED = {
  idempotencyKeyDigest: "digest-1",
  fingerprint: "print-1",
  idempotencyExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
};
const THREAD: ErasureTarget = {
  scope: { kind: ErasureKind.Thread, tenantId: "default", threadId: "thread-1" },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
};

describe("an erasure beside a withdrawal of the same thread", () => {
  it("waits for the first root of the common order and holds no other meanwhile", async () => {
    const queue = new MySqlRootExecutionQueueRepository(
      connectionTo(database.url()),
      new VirtualClock(),
      new TestApplicationContext(),
      new RecordingLogger(),
    );
    await queue.enqueue(rootOf("a-keyed", KEYED));
    await queue.enqueue(rootOf("b-plain", {}));
    const lock = (id: string): string =>
      `SELECT 1 AS one FROM agboss_root_execution_queue WHERE tenant_id = 'default' AND execution_id = '${id}' FOR UPDATE`;

    const result = await connectionTo(database.url())
      .pool.inTransaction(async (client) => {
        await firstRowOf(client, lock("a-keyed"), []);
        const row = await firstRowOf(client, "SELECT CONNECTION_ID() AS id", []);
        const erasure = queue.eraseData(THREAD);
        const isBlocked = await blockedBy(
          database.url(),
          Number(Reflect.get(Object(row), "id")),
          erasure,
        );
        const free = await firstRowOf(client, `${lock("b-plain")} SKIP LOCKED`, []);
        return { erasure, isBlocked, isFree: free !== undefined };
      })
      .then(async ({ erasure, ...seen }) => ({ ...seen, report: await erasure }));

    expect(result).toMatchObject({
      isBlocked: true,
      isFree: true,
      report: {
        erased: { agboss_root_execution_queue: 1 },
        tombstoned: { agboss_root_execution_queue: 1 },
      },
    });
  });
});
