import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MySqlRootExecutionQueueRepository } from "../../src/stores/mysql-root-execution-queue.repository.js";
import { INSERT, valuesOf } from "../../src/stores/root-queue/root-rows.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onDatabase, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/record-stores.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { holding, waiting } from "./queue-lock-support.js";
import { ORDERS, Step } from "./rotation-support.js";

/**
 * One root of one business key while its `idempotencySecret` is replaced instance by instance (agbossjs/agboss#1628): two
 * instances hold its two digests the other way round, and a second row is a second run of the whole tree.
 */
const database = testDatabase();

const queueOf = (instanceId: string): MySqlRootExecutionQueueRepository =>
  new MySqlRootExecutionQueueRepository(
    connectionTo(database.url()),
    new VirtualClock(),
    new TestApplicationContext(instanceId),
    new RecordingLogger(),
  );

/** The root `executionId` under business key `order`, as an instance at `step` queues it. */
const rootAt = (step: Step, executionId: string, order: string): QueuedRootExecution => {
  const [current, previous] = step === Step.Prepared ? ["old", "new"] : ["new", "old"];
  return {
    tenantId: "default",
    executionId,
    threadId: "thread-1",
    workflow: "items-workflow",
    start: "items-start",
    status: ExecutionRecordStatus.Queued,
    payload: '{"input":{}}',
    tenantWeight: 1,
    queuedAt: new Date("2026-01-05T09:00:00.000Z"),
    idempotencyKeyDigest: `${current}-${order}`,
    previousKeyDigest: `${previous}-${order}`,
    fingerprint: `${current}-print`,
    previousFingerprint: `${previous}-print`,
  };
};

const rowsLike = async (prefix: string): Promise<unknown> => {
  const [rows] = await onDatabase(database.url(), [
    `SELECT execution_id FROM agboss_root_execution_queue WHERE execution_id LIKE '${prefix}%' ORDER BY execution_id`,
  ]);
  return rows;
};

describe("a root of one business key from two steps of a new secret's rollout", () => {
  it.each(ORDERS)(
    "at the same moment, the first stopped before its row is written: one is queued (first: %s; then: %s)",
    async (one, other) => {
      const order = one === Step.Prepared ? "race-1" : "race-2";
      const first = rootAt(one, `${order}-a`, order);
      const held = { ...first, executionId: "held", threadId: "thread-held" };
      // a row of the first one's digest, not committed: its insert waits for it, after its own look
      const holder = await holding(database.url(), INSERT, valuesOf(held));
      const early = queueOf("instance-1").enqueue(first);
      await waiting(database.url(), 1, early);
      const late = queueOf("instance-2").enqueue(rootAt(other, `${order}-b`, order));
      // the second waits as well, or is through: the server says which
      await waiting(database.url(), 2, late);
      await holder.end();

      expect((await early).kind).toBe("enqueued");
      expect(await late).toMatchObject({ kind: "replayed", row: { executionId: `${order}-a` } });
      expect(await rowsLike(order)).toEqual([{ execution_id: `${order}-a` }]);
    },
  );

  it("many keys at once from both steps: each queued once, and no two instances block each other", async () => {
    const [a, b] = [queueOf("instance-1"), queueOf("instance-2")];
    const orders = Array.from({ length: 12 }, (_, index) => `many-${String(index)}`);

    const outcomes = await Promise.all(
      orders.map((order) =>
        Promise.all([
          a.enqueue(rootAt(Step.Prepared, `${order}-a`, order)),
          b.enqueue(rootAt(Step.Rotated, `${order}-b`, order)),
        ]),
      ),
    );

    expect(outcomes.map((pair) => pair.map(({ kind }) => kind).sort())).toEqual(
      orders.map(() => ["enqueued", "replayed"]),
    );
  });
});
