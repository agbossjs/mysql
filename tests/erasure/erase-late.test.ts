/**
 * agbossjs/agboss#1628 — what an erasure run by a 0.1.3 instance leaves in the tables of 0.1.4, which it does not know:
 * the tree is marked erased, its queued root and its stream stay. The sweep of a 0.1.4 instance finishes that erasure whatever
 * the cutoff and whether or not the tree ended, says how much it found, and finds nothing the second time.
 */
import {
  ExecutionRecordStatus,
  LogLevel,
  type QueuedRootExecution,
  type RootExecutionQueueRepository,
  type SequencedExecutionEvent,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlExecutionStreamRepository } from "../../src/stores/mysql-execution-stream.repository.js";
import { MySqlRootExecutionQueueRepository } from "../../src/stores/mysql-root-execution-queue.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onDatabase, testDatabase, truncateAll } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";

const database = testDatabase();
beforeEach(() => truncateAll(database.url()));

const open: MySqlConnection[] = [];
afterEach(async () => {
  for (const connection of open.splice(0)) await connection.onDestroy();
});

const rowsOf = async (sql: string): Promise<Record<string, unknown>[]> =>
  (await onDatabase(database.url(), [sql]))[0] as Record<string, unknown>[];

const LONG_AGO = new Date(0);
const FAR_AHEAD = new Date("2100-01-01T00:00:00.000Z");
const MORE_THAN_A_BATCH = 250;
const KEYED = {
  idempotencyKeyDigest: "digest-1",
  fingerprint: "print-1",
  idempotencyExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
};

const rootOf = (
  executionId: string,
  fields: Partial<QueuedRootExecution> = {},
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

const treeOf = (rootExecutionId: string) => ({
  tenantId: "default",
  rootExecutionId,
  threadId: "thread-1",
  ownerId: undefined,
});

const eventOf = (root: string): Omit<SequencedExecutionEvent, "sequence"> => ({
  at: "2026-01-05T09:00:00.000Z",
  tenantId: "default",
  rootExecutionId: root,
  executionId: root,
  workflow: "w",
  event: {
    kind: "text-delta",
    step: { agent: "a", visit: 1, branch: "b", attempt: 1 },
    delta: "secret",
  },
});

/** The two stores of one instance, and what they log. */
function stores() {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
  open.push(connection);
  const logger = new RecordingLogger();
  const clock = new VirtualClock();
  return {
    logger,
    queue: new MySqlRootExecutionQueueRepository(
      connection,
      clock,
      new TestApplicationContext(),
      logger,
    ),
    streams: new MySqlExecutionStreamRepository(connection, clock, logger),
  };
}

/** The trees marked erased, as an instance that does not know this version's tables leaves them. */
const markedByOlder = (...roots: readonly string[]): Promise<unknown> =>
  onDatabase(database.url(), [
    `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at)
     VALUES ${roots.map((root) => `('default', '${root}', 1)`).join(", ")} ON DUPLICATE KEY UPDATE erased_at = 1`,
  ]);

/** `count` queued roots of trees that are erased. */
async function plantedErased(count: number): Promise<void> {
  const roots = Array.from({ length: count }, (_, at) => `planted-${String(at)}`);
  await onDatabase(database.url(), [
    `INSERT INTO agboss_root_execution_queue
       (tenant_id, execution_id, thread_id, workflow, start_name, status, payload, tenant_weight, queued_at)
     VALUES ${roots.map((root) => `('default', '${root}', 't', 'w', 's', 'cancelled', 'secret', 1, 1)`).join(", ")}`,
  ]);
  await markedByOlder(...roots);
}

const streamRoots = async () => ({
  heads: (
    await rowsOf("SELECT root_execution_id AS root FROM agboss_execution_stream_heads ORDER BY 1")
  ).map((row) => row.root),
  events: (
    await rowsOf("SELECT root_execution_id AS root FROM agboss_execution_stream_events ORDER BY 1")
  ).map((row) => row.root),
});

/** A root that a worker answered. */
async function endedRoot(queue: RootExecutionQueueRepository): Promise<void> {
  await queue.enqueue(rootOf("ended"));
  const claimed = await queue.claimNextQueued();
  expect(claimed?.executionId).toBe("ended");
  await queue.completeIfClaimed(
    "default",
    "ended",
    claimed?.claimedAt ?? LONG_AGO,
    ExecutionRecordStatus.Answered,
  );
}

describe("the sweep finishes an erasure an older version ran", () => {
  it("of the root queue: a keyed root is tombstoned, any other deleted; another tree and another tenant keep theirs", async () => {
    const { queue, logger } = stores();
    await queue.enqueue(rootOf("late-plain"));
    await queue.enqueue(rootOf("late-keyed", KEYED));
    await queue.enqueue(rootOf("live"));
    await queue.enqueue(rootOf("late-plain", { tenantId: "other" }));
    await markedByOlder("late-plain", "late-keyed");

    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(2);

    expect(await queue.findByTenantIdAndExecutionId("default", "late-plain")).toBeUndefined();
    const keyed = await queue.findByTenantIdAndExecutionId("default", "late-keyed");
    expect(keyed).toMatchObject({ status: ExecutionRecordStatus.Cancelled, erased: true });
    expect(JSON.stringify(keyed)).not.toContain("secret");
    for (const kept of [
      { tenantId: "default", id: "live" },
      { tenantId: "other", id: "late-plain" },
    ])
      expect(await queue.findByTenantIdAndExecutionId(kept.tenantId, kept.id)).toMatchObject({
        payload: "secret",
      });
    expect(logger.entries).toEqual([
      {
        level: LogLevel.Warn,
        code: "root-queue.erasure-finished",
        message:
          "2 rows of agboss_root_execution_queue belonged to erased trees and were erased now: their erasure had not removed them " +
          "(an instance of an older version ran it, or it is still running)",
        time: expect.any(Date) as Date,
        attributes: { table: "agboss_root_execution_queue", rows: 2 },
      },
    ]);
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(0);
    expect(logger.entries).toHaveLength(1);
  });

  it("of the streams: the events go with their head, of a tree that has not ended too; another tree's stay", async () => {
    const { streams, logger } = stores();
    for (const id of ["late-1", "late-2", "live"])
      await streams.appendBatch(treeOf(id), [eventOf(id), eventOf(id)], { maxEventsPerTree: 10 });
    await markedByOlder("late-1", "late-2");

    expect(await streams.deleteExpired(LONG_AGO, () => Promise.resolve(false))).toBe(2);

    expect(await streamRoots()).toEqual({ heads: ["live"], events: ["live", "live"] });
    expect(logger.entries).toMatchObject([
      {
        level: LogLevel.Warn,
        code: "execution-stream.erasure-finished",
        attributes: { table: "agboss_execution_stream_heads", rows: 2 },
      },
    ]);
    expect(logger.entries[0]?.message).toMatch(
      /^2 streams of agboss_execution_stream_heads belonged/,
    );
    expect(await streams.deleteExpired(LONG_AGO, () => Promise.resolve(false))).toBe(0);
    expect(logger.entries).toHaveLength(1);
  });

  it("more than one batch is finished in one sweep, and the expired rows of the same sweep are counted with it", async () => {
    const { queue, logger } = stores();
    await plantedErased(MORE_THAN_A_BATCH);
    await endedRoot(queue);

    expect(await queue.deleteExpiredBefore(FAR_AHEAD)).toBe(MORE_THAN_A_BATCH + 1);

    expect(logger.entries).toMatchObject([{ attributes: { rows: MORE_THAN_A_BATCH } }]);
  });

  it("a clean-up that fails is logged and stops nothing: the expired rows and streams of the same sweep still go", async () => {
    const { queue, streams, logger } = stores();
    await endedRoot(queue);
    await streams.appendBatch(treeOf("old"), [eventOf("old")], {
      maxEventsPerTree: 10,
      expiresAt: new Date("2026-01-06T00:00:00.000Z"),
    });
    await onDatabase(database.url(), ["RENAME TABLE agboss_tree_fences TO hidden_fences"]);
    try {
      expect(await queue.deleteExpiredBefore(FAR_AHEAD)).toBe(1);
      expect(await streams.deleteExpired(FAR_AHEAD, () => Promise.resolve(true))).toBe(1);
    } finally {
      await onDatabase(database.url(), ["RENAME TABLE hidden_fences TO agboss_tree_fences"]);
    }

    expect(await streamRoots()).toEqual({ heads: [], events: [] });
    expect(logger.entries).toMatchObject([
      { code: "root-queue.erasure-unfinished", attributes: { rows: 0 } },
      { code: "execution-stream.erasure-unfinished", attributes: { rows: 0 } },
    ]);
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(0);
    expect(logger.entries).toHaveLength(2);
  });

  it("what went before a failure is counted: a later tree that fails does not hide the first ones", async () => {
    const { queue, logger } = stores();
    await plantedErased(3);
    await onDatabase(database.url(), [
      `CREATE TRIGGER refuse_planted BEFORE DELETE ON agboss_root_execution_queue FOR EACH ROW
         BEGIN IF OLD.execution_id = 'planted-2' THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'refused planted-2'; END IF; END`,
    ]);
    try {
      expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(2);
    } finally {
      await onDatabase(database.url(), ["DROP TRIGGER refuse_planted"]);
    }

    expect(logger.entries).toMatchObject([
      { code: "root-queue.erasure-unfinished", attributes: { rows: 2 } },
      { code: "root-queue.erasure-finished", attributes: { rows: 2 } },
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain("refused planted");
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(1);
  });

  it("more expired streams than a page: every ended tree's goes, one that has not ended in front of them stays", async () => {
    const { streams } = stores();
    const ids = Array.from({ length: MORE_THAN_A_BATCH }, (_, at) => `old-${String(at)}`);
    await onDatabase(database.url(), [
      `INSERT INTO agboss_execution_stream_heads
         (tenant_id, root_execution_id, thread_id, first_seq, last_seq, is_terminal, updated_at, expires_at)
       VALUES ('default', 'live', 't', 1, 1, 0, 1, 1), ${ids
         .map((id, at) => `('default', '${id}', 't', 1, 1, 1, 1, ${String(1 + (at % 2))})`)
         .join(", ")}`,
    ]);

    const swept = await streams.deleteExpired(FAR_AHEAD, (tree) =>
      Promise.resolve(tree.rootExecutionId !== "live"),
    );

    expect(swept).toBe(MORE_THAN_A_BATCH);
    expect((await streamRoots()).heads).toEqual(["live"]);
  });
});
