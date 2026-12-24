import {
  ApplicationContext,
  ErasureKind,
  ExecutionRecordStatus,
  type HostContext,
  type QueuedRootExecution,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import mysql from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { firstRowOf } from "../../src/connection/query.js";
import { MySqlRootExecutionQueueRepository } from "../../src/stores/mysql-root-execution-queue.repository.js";
import { savedRoot } from "../../src/stores/root-queue/root-save.js";
import { onDatabase, testDatabase, truncateAll } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { blockedBy, holding, type Holder } from "./queue-lock-support.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * Each clause of the root queue's statements a test proves (agbossjs/agboss#1614, as the child queue's): dropping it from
 * the statement, one at a time, fails one of these — the claim passes a row another instance is claiming and waits for none,
 * a withdrawal and an enqueue wait for the rows and the fence they must, every statement is its tenant's own (two tenants
 * that share every id), and what the data map says of a tree is what `holdsDataOf` finds. The table is emptied before each
 * case: a claim takes the first queued root of the whole table.
 */
const database = testDatabase();
beforeEach(() => truncateAll(database.url()));

class TestContext extends ApplicationContext {
  readonly name = "mysql-test-application";
  readonly version = "1.0.0";
  readonly startedAt = new Date("2026-01-05T09:00:00.000Z");
  readonly profiles: ApplicationContext["profiles"] = ["test"];
  readonly host: HostContext = {
    hostname: "test-host",
    pid: 1,
    platform: "linux",
    runtimeVersion: "v22.13.0",
  };
  constructor(readonly instanceId: string) {
    super();
  }
}

const open: { connections: MySqlConnection[]; holders: Holder[] } = {
  connections: [],
  holders: [],
};
afterEach(async () => {
  for (const holder of open.holders.splice(0)) await holder.end();
  for (const connection of open.connections.splice(0)) await connection.onDestroy();
});

function queueOf(instanceId = "instance-1", impatient = false): MySqlRootExecutionQueueRepository {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 8 });
  open.connections.push(connection);
  return new MySqlRootExecutionQueueRepository(
    impatient ? impatientConnection(connection) : connection,
    new VirtualClock(),
    new TestContext(instanceId),
    new RecordingLogger(),
  );
}

const root = (
  executionId: string,
  overrides: Partial<QueuedRootExecution> = {},
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "items-workflow",
  start: "items-start",
  status: ExecutionRecordStatus.Queued,
  payload: '{"input":{}}',
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
  ...overrides,
});

async function rowsOf(sql: string): Promise<Record<string, unknown>[]> {
  const [rows] = await onDatabase(database.url(), [sql]);
  return rows as Record<string, unknown>[];
}

describe("the claim", () => {
  it("passes a row another instance is claiming and waits for none: the next row is claimed at once", async () => {
    const queue = queueOf("instance-2", true);
    await queue.enqueue(root("r-1", { queuedAt: new Date("2026-01-05T09:00:01Z") }));
    await queue.enqueue(root("r-2", { queuedAt: new Date("2026-01-05T09:00:02Z") }));
    open.holders.push(
      await holding(
        database.url(),
        "SELECT 1 FROM agboss_root_execution_queue WHERE execution_id = 'r-1' FOR UPDATE",
      ),
    );

    const claimed = await queue.claimNextQueued();

    expect(claimed).toMatchObject({ executionId: "r-2", instanceId: "instance-2" });
  });

  it("marks the root of its own tenant only: another tenant's one id stays queued", async () => {
    const queue = queueOf();
    await queue.enqueue(root("same-id", { tenantId: "tenant-a" }));
    await queue.enqueue(root("same-id", { tenantId: "tenant-b" }));

    await queue.claimNextQueued();

    expect(await rowsOf("SELECT status FROM agboss_root_execution_queue ORDER BY status")).toEqual([
      { status: "queued" },
      { status: "running" },
    ]);
  });

  it("takes no erased row, and no row pinned to another build", async () => {
    const queue = queueOf();
    await queue.enqueue(root("r-erased", { queuedAt: new Date("2026-01-05T09:00:01Z") }));
    await queue.enqueue(
      root("r-pinned", { targetBuildId: "v2", queuedAt: new Date("2026-01-05T09:00:02Z") }),
    );
    await onDatabase(database.url(), [
      "UPDATE agboss_root_execution_queue SET erased = 1 WHERE execution_id = 'r-erased'",
    ]);

    expect(await queue.claimNextQueued()).toBeUndefined();
    expect(await queue.claimNextQueued({ buildSequence: 1, entries: [], selfBuildId: "v1" })).toBe(
      undefined,
    );
    expect(
      await queue.claimNextQueued({ buildSequence: 1, entries: [], selfBuildId: "v2" }),
    ).toMatchObject({ executionId: "r-pinned" });
  });

  it("skips an unread row and the later rows of its thread, never another thread's; a row of a codec it reads is taken", async () => {
    const queue = queueOf();
    const at = (second: number) => new Date(`2026-01-05T09:00:0${String(second)}Z`);
    await queue.enqueue(root("r-unread", { payloadCodec: "zstd", queuedAt: at(1) }));
    await queue.enqueue(root("r-behind", { queuedAt: at(2) }));
    await queue.enqueue(root("r-other", { threadId: "thread-2", queuedAt: at(3) }));
    const codecs = { known: ["gzip"], giveUpBefore: new Date("2026-01-05T08:00:00Z") };

    expect(await queue.claimNextQueued(undefined, codecs)).toMatchObject({
      executionId: "r-other",
    });
    expect(await queue.claimNextQueued(undefined, codecs)).toBeUndefined();
    expect(await queue.codecBlocked(codecs, 10)).toMatchObject({ count: 2 });
    expect((await queue.codecBlocked(codecs, 10)).rows.map((row) => row.executionId)).toEqual([
      "r-unread",
    ]);
    expect(
      await queue.claimNextQueued(undefined, {
        known: ["zstd"],
        giveUpBefore: codecs.giveUpBefore,
      }),
    ).toMatchObject({ executionId: "r-unread" });
  });
});

describe("the statements of a root are its tenant's own", () => {
  it("finds, requeues, ends and withdraws the root of its tenant, not the other's of the same ids", async () => {
    const queue = queueOf();
    for (const tenantId of ["tenant-a", "tenant-b"])
      await queue.enqueue(root("same-id", { tenantId }));
    const claimed = await queue.claimNextQueued();
    const claimedAt = claimed?.claimedAt ?? new Date(0);
    const claimedTenant = claimed?.tenantId ?? "";
    const other = claimedTenant === "tenant-a" ? "tenant-b" : "tenant-a";

    expect(await queue.requeueIfClaimed(other, "same-id", claimedAt)).toBe(false);
    expect(
      await queue.completeIfClaimed(other, "same-id", claimedAt, ExecutionRecordStatus.Answered),
    ).toBe(false);
    expect(
      await queue.completeByTenantIdAndExecutionId(
        other,
        "same-id",
        ExecutionRecordStatus.Answered,
      ),
    ).toBe(false);
    expect(await queue.withdrawQueuedByExecutionId(claimedTenant, "same-id")).toBe(false);
    expect(await queue.withdrawQueuedByThread(claimedTenant, "thread-1")).toEqual([]);
    expect(await queue.withdrawQueuedByThread(other, "thread-1")).toHaveLength(1);
    expect(await queue.findByTenantIdAndExecutionId(other, "same-id")).toBeUndefined();
    expect(await queue.requeueIfClaimed(claimedTenant, "same-id", claimedAt)).toBe(true);
  });

  it("holds the data of a tree by its root, its executions and its thread, in its tenant only", async () => {
    const queue = queueOf();
    await queue.enqueue(root("r-1", { ownerId: "owner-1" }));
    const tree = { tenantId: "default", rootExecutionId: "r-1", executionIds: [] };

    expect(await queue.holdsDataOf(tree)).toBe(true);
    expect(await queue.holdsDataOf({ ...tree, tenantId: "other" })).toBe(false);
    expect(await queue.holdsDataOf({ ...tree, rootExecutionId: "r-2" })).toBe(false);
    // the thread names the data too, when the asker knows it: the last tree of an owner's thread
    expect(await queue.holdsDataOf({ ...tree, rootExecutionId: "r-2", threadId: "thread-1" })).toBe(
      true,
    );
    expect(await queue.holdsDataOf({ ...tree, rootExecutionId: "r-2", threadId: "thread-9" })).toBe(
      false,
    );
  });
});

/** A transaction of its own holding `statement`'s locks until `commit`; the server's id of its connection. */
async function transaction(statement: string): Promise<{
  readonly id: number;
  readonly run: (statement: string) => Promise<void>;
  readonly commit: () => Promise<void>;
}> {
  const connection = await mysql.createConnection({
    uri: database.url(),
    charset: "UTF8MB4_0900_BIN",
  });
  await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
  await connection.query("START TRANSACTION");
  await connection.query(statement);
  const [rows] = await connection.query("SELECT CONNECTION_ID() AS id");
  const [first] = rows as { id: number }[];
  open.holders.push({ id: first?.id ?? -1, end: () => connection.end() });
  return {
    id: first?.id ?? -1,
    run: async (next) => {
      await connection.query(next);
    },
    commit: async () => {
      await connection.query("COMMIT");
    },
  };
}

describe("a withdrawal and an enqueue wait for what they must", () => {
  it("a withdrawal waits for a claimer's lock on the row, then finds it no longer queued and withdraws nothing", async () => {
    const queue = queueOf();
    await queue.enqueue(root("r-1"));
    const claimer = await transaction(
      "UPDATE agboss_root_execution_queue SET status = 'running', instance_id = 'other' WHERE execution_id = 'r-1'",
    );
    const withdrawn = queue.withdrawQueuedByExecutionId("default", "r-1");

    expect(await blockedBy(database.url(), claimer.id, withdrawn)).toBe(true);
    await claimer.commit();

    expect(await withdrawn).toBe(false);
    expect(await rowsOf("SELECT status FROM agboss_root_execution_queue")).toEqual([
      { status: "running" },
    ]);
  });

  it("a thread's withdrawal waits for the claimer too, and takes only the rows still queued", async () => {
    const queue = queueOf();
    await queue.enqueue(root("r-1", { queuedAt: new Date("2026-01-05T09:00:01Z") }));
    await queue.enqueue(root("r-2", { queuedAt: new Date("2026-01-05T09:00:02Z") }));
    const claimer = await transaction(
      "UPDATE agboss_root_execution_queue SET status = 'running', instance_id = 'other' WHERE execution_id = 'r-1'",
    );
    const withdrawn = queue.withdrawQueuedByThread("default", "thread-1");

    expect(await blockedBy(database.url(), claimer.id, withdrawn)).toBe(true);
    await claimer.commit();

    expect((await withdrawn).map((row) => row.executionId)).toEqual(["r-2"]);
  });

  it("a claimer that holds the row and then writes it finishes: the waiting withdrawal and release hold no index entry it needs", async () => {
    const queue = queueOf();
    const R_1 = "tenant_id = 'default' AND execution_id = 'r-1'";
    const waiting = {
      withdrawal: () => queue.withdrawQueuedByThread("default", "thread-1"),
      release: () => queue.releasePinnedBuildForExperiment("exp-1"),
    };
    const outcomes: unknown[] = [];
    for (const [id, start] of Object.entries(waiting)) {
      await truncateAll(database.url());
      await queue.enqueue(root("r-1", { experimentId: "exp-1", targetBuildId: "v2" }));
      const claimer = await transaction(
        `SELECT 1 FROM agboss_root_execution_queue WHERE ${R_1} FOR UPDATE`,
      );
      const work = start();
      expect(await blockedBy(database.url(), claimer.id, work), id).toBe(true);

      // the claim's second statement writes every index the row's status is in
      await claimer.run(
        `UPDATE agboss_root_execution_queue SET status = 'running', instance_id = 'other' WHERE ${R_1}`,
      );
      await claimer.commit();
      outcomes.push(await work);
    }

    expect(outcomes).toEqual([[], 0]);
    expect(await rowsOf("SELECT status, target_build_id FROM agboss_root_execution_queue")).toEqual(
      [{ status: "running", target_build_id: "v2" }],
    );
  });

  it("the release of an experiment unpins its queued roots, drops its shadows and leaves what is claimed or another's", async () => {
    const queue = queueOf();
    const of = (id: string, fields: Partial<QueuedRootExecution>) =>
      queue.enqueue(root(id, { experimentId: "exp-1", targetBuildId: "v2", ...fields }));
    await of("r-pinned", {});
    await of("r-shadow", { isShadowDryRun: true });
    await of("r-other", { experimentId: "exp-2" });
    await of("r-running", {});
    await onDatabase(database.url(), [
      "UPDATE agboss_root_execution_queue SET status = 'running' WHERE execution_id = 'r-running'",
    ]);

    expect(await queue.releasePinnedBuildForExperiment("exp-1")).toBe(2);
    expect(
      await rowsOf(
        "SELECT execution_id, target_build_id FROM agboss_root_execution_queue ORDER BY execution_id",
      ),
    ).toEqual([
      { execution_id: "r-other", target_build_id: "v2" },
      { execution_id: "r-pinned", target_build_id: null },
      { execution_id: "r-running", target_build_id: "v2" },
    ]);
  });

  it("an erasure counts a root with no business key as erased and a keyed one as tombstoned, each once", async () => {
    const queue = queueOf();
    await queue.enqueue(root("r-plain"));
    await queue.enqueue(root("r-keyed", { idempotencyKeyDigest: "key-a", fingerprint: "print-1" }));

    const report = await queue.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "default" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(report.erased).toEqual({ agboss_root_execution_queue: 1 });
    expect(report.tombstoned).toEqual({ agboss_root_execution_queue: 1 });
    expect(await rowsOf("SELECT execution_id FROM agboss_root_execution_queue")).toEqual([
      { execution_id: "r-keyed" },
    ]);
  });

  it("an enqueue waits for a holder of its tree's fence row (an erasure marking it), then reads it erased and writes nothing", async () => {
    const queue = queueOf();
    await onDatabase(database.url(), [
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES ('default', 'r-1')",
    ]);
    const erasure = await transaction(
      "UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = 'default' AND root_execution_id = 'r-1'",
    );
    const enqueued = queue.enqueue(root("r-1"));

    expect(await blockedBy(database.url(), erasure.id, enqueued)).toBe(true);
    await erasure.commit();

    expect(await enqueued).toEqual({ kind: "erased" });
    expect(await rowsOf("SELECT execution_id FROM agboss_root_execution_queue")).toEqual([]);
  });

  it("an erasure waits for an enqueue of a root that has no fence row, and the enqueue leaves none", async () => {
    const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 2 });
    open.connections.push(connection);
    const seen: { waited?: boolean; marked?: Promise<Holder> } = {};
    const outcome = await connection.pool.inTransaction(async (session) => {
      const saved = await savedRoot(session, root("r-1"), Date.now());
      const id = Number(
        Reflect.get(Object(await firstRowOf(session, "SELECT CONNECTION_ID() AS id")), "id"),
      );
      seen.marked = holding(
        database.url(),
        "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) VALUES ('default', 'r-1', 1) ON DUPLICATE KEY UPDATE erased_at = 1",
      );
      seen.waited = await blockedBy(database.url(), id, seen.marked);
      return saved;
    });
    const eraser = await seen.marked;
    if (eraser !== undefined) await eraser.end();

    expect(outcome.kind).toBe("enqueued");
    expect(seen.waited).toBe(true);
    expect(await rowsOf("SELECT root_execution_id FROM agboss_tree_fences")).toEqual([]);
  });

  it("an enqueue behind an erasure that marks a tree with no fence row yet takes its row back", async () => {
    const queue = queueOf();
    const erasure = await transaction(
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) VALUES ('default', 'r-1', 1)",
    );
    const enqueued = queue.enqueue(root("r-1"));

    expect(await blockedBy(database.url(), erasure.id, enqueued)).toBe(true);
    await erasure.commit();

    expect(await enqueued).toEqual({ kind: "erased" });
    expect(await rowsOf("SELECT execution_id FROM agboss_root_execution_queue")).toEqual([]);
  });
});
