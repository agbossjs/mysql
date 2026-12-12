import {
  ApplicationContext,
  ChildPlacement,
  ExecutionRecordStatus,
  type ChildClaimEligibility,
  type HostContext,
  type QueuedChildExecution,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { ExecutionError } from "@agboss/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { eligibleOf } from "../../src/stores/child-queue/child-queue-sql.js";
import { MySqlChildExecutionQueueRepository } from "../../src/stores/mysql-child-execution-queue.repository.js";
import { onDatabase, testDatabase, truncateAll } from "../support/database.js";
import { blockedBy, holding, type Holder } from "./queue-lock-support.js";

/**
 * Each clause of the queue's statements a test proves (agbossjs/agboss#1302, #1465 AC5): dropping it from the
 * statement, one at a time, fails one of these. The table is emptied before each case: a claim takes the first queued
 * child of the whole table.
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

function queueOf(instanceId = "instance-1"): MySqlChildExecutionQueueRepository {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 8 });
  open.connections.push(connection);
  return new MySqlChildExecutionQueueRepository(
    connection,
    new VirtualClock(),
    new TestContext(instanceId),
  );
}

const child = (
  executionId: string,
  overrides: Partial<QueuedChildExecution> = {},
): QueuedChildExecution => ({
  tenantId: "default",
  executionId,
  rootExecutionId: "root-1",
  parentExecutionId: "root-1",
  rootWorkflow: "items-workflow",
  workflow: "item-workflow",
  depth: 2,
  status: ExecutionRecordStatus.Queued,
  run: "{}",
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
  ...overrides,
});

async function rowsOf(sql: string): Promise<unknown[]> {
  const [rows] = await onDatabase(database.url(), [sql]);
  return rows as unknown[];
}

describe("MySqlChildExecutionQueueRepository: its statements' clauses", () => {
  it("a paused child queued again keeps nothing of its last run: no claim, no end, no failure", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("resumed"));
    await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    await queue.completeByTenantIdAndExecutionId("default", "resumed", {
      status: ExecutionRecordStatus.Paused,
      failure: "left over",
    });

    const queued = await queue.saveIfAbsent(child("resumed"));

    expect(queued).toBe(true);
    const read = await queue.findByTenantIdAndExecutionId("default", "resumed");
    expect(read).toMatchObject({ status: ExecutionRecordStatus.Queued });
    expect(read?.instanceId).toBeUndefined();
    expect(read?.claimedAt).toBeUndefined();
    expect(read?.endedAt).toBeUndefined();
    expect(read?.failure).toBeUndefined();
  });

  it("a running claim is queued again only by the save that names that claim's claimedAt", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("lost"));
    const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc();

    expect(await queue.saveIfAbsent(child("lost"))).toBe(false);
    expect(await queue.saveIfAbsent(child("lost", { claimedAt: new Date(Date.now() + 1) }))).toBe(
      false,
    );
    expect(await queue.saveIfAbsent(child("lost", { claimedAt: claimed?.claimedAt }))).toBe(true);
  });

  it("of many instances saving one child at once exactly one gets true", async () => {
    const queues = Array.from({ length: 6 }, () => queueOf());

    const saved = await Promise.all(queues.map((queue) => queue.saveIfAbsent(child("one"))));

    expect(saved.filter(Boolean)).toHaveLength(1);
  });

  it("a save of an erased tree is refused, nothing queued", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("first"));
    await onDatabase(database.url(), [
      "UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = 'default' AND root_execution_id = 'root-1'",
    ]);

    await expect(queue.saveIfAbsent(child("second"))).rejects.toBeInstanceOf(ExecutionError.Erased);

    expect(await rowsOf("SELECT execution_id FROM agboss_child_execution_queue")).toEqual([
      { execution_id: "first" },
    ]);
  });

  it("a claim marks the child of its own tenant only: another tenant's one id stays queued", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("same-id", { tenantId: "tenant-a" }));
    await queue.saveIfAbsent(child("same-id", { tenantId: "tenant-b" }));

    await queue.claimFirstByStatusQueuedOrderByDepthDesc();

    expect(await rowsOf("SELECT status FROM agboss_child_execution_queue ORDER BY status")).toEqual(
      [{ status: "queued" }, { status: "running" }],
    );
  });

  it("finds a child of its own tenant only", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("same-id", { tenantId: "tenant-a" }));

    expect(await queue.findByTenantIdAndExecutionId("tenant-b", "same-id")).toBeUndefined();
    expect(await queue.findByTenantIdAndExecutionId("tenant-a", "same-id")).toBeDefined();
  });

  it("completes the running child it names, of its tenant and instance: no other running child is ended", async () => {
    const queue = queueOf();
    for (const [tenantId, executionId] of [
      ["tenant-a", "one"],
      ["tenant-a", "two"],
      ["tenant-b", "one"],
    ] as const) {
      await queue.saveIfAbsent(child(executionId, { tenantId }));
      await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    }

    const stranger = await queueOf("instance-2").completeByTenantIdAndExecutionId(
      "tenant-a",
      "one",
      {
        status: ExecutionRecordStatus.Answered,
      },
    );
    const done = await queue.completeByTenantIdAndExecutionId("tenant-a", "one", {
      status: ExecutionRecordStatus.Answered,
    });

    expect([stranger, done]).toEqual([false, true]);
    expect(
      await rowsOf(
        "SELECT tenant_id, execution_id, status FROM agboss_child_execution_queue ORDER BY 1, 2",
      ),
    ).toEqual([
      { tenant_id: "tenant-a", execution_id: "one", status: ExecutionRecordStatus.Answered },
      { tenant_id: "tenant-a", execution_id: "two", status: ExecutionRecordStatus.Running },
      { tenant_id: "tenant-b", execution_id: "one", status: ExecutionRecordStatus.Running },
    ]);
  });

  it("a withdrawal removes a child still queued, of its tenant, and no claimed one", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("same-id", { tenantId: "tenant-a", depth: 3 }));
    await queue.saveIfAbsent(child("same-id", { tenantId: "tenant-b" }));
    await queue.claimFirstByStatusQueuedOrderByDepthDesc();

    expect(await queue.withdrawByTenantIdAndExecutionIdIfQueued("tenant-a", "same-id")).toBe(false);
    expect(await queue.withdrawByTenantIdAndExecutionIdIfQueued("tenant-b", "same-id")).toBe(true);
    expect(await rowsOf("SELECT tenant_id FROM agboss_child_execution_queue")).toEqual([
      { tenant_id: "tenant-a" },
    ]);
  });

  it("a claim passes over a row another claimer holds locked: it never waits for it", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("held", { depth: 3 }));
    await queue.saveIfAbsent(child("free", { depth: 2 }));
    const holder = await holding(
      database.url(),
      "SELECT 1 FROM agboss_child_execution_queue WHERE execution_id = 'held' FOR UPDATE",
    );
    open.holders.push(holder);
    const claim = queue.claimFirstByStatusQueuedOrderByDepthDesc();

    const waited = await blockedBy(database.url(), holder.id, claim);

    expect(waited).toBe(false);
    expect(await claim).toMatchObject({ executionId: "free" });
  });

  it("many claimers at once each get a different child, every child once", async () => {
    const queues = Array.from({ length: 6 }, (_unused, index) =>
      queueOf(`instance-${String(index)}`),
    );
    for (let index = 0; index < 6; index += 1)
      await queues[0]?.saveIfAbsent(child(`c-${String(index)}`));

    const claimed = await Promise.all(
      queues.map((queue) => queue.claimFirstByStatusQueuedOrderByDepthDesc()),
    );

    expect(new Set(claimed.map((one) => one?.executionId)).size).toBe(6);
    expect(await rowsOf("SELECT status FROM agboss_child_execution_queue GROUP BY status")).toEqual(
      [{ status: "running" }],
    );
  });
});

describe("the build eligibility of a claim (agbossjs/agboss#1465 AC5)", () => {
  const build = (sequence: number, snapshotHash: string, entryKey: string) => ({
    buildId: `build-${String(sequence)}`,
    snapshotHash,
    buildSequence: sequence,
    entryKey,
  });
  const claimer = (rank: number, ...entries: [string, string][]): ChildClaimEligibility => ({
    buildSequence: rank,
    entries: entries.map(([snapshotHash, entryKey]) => ({ snapshotHash, entryKey })),
  });

  it("no eligibility: no clause and no parameter", () => {
    expect(eligibleOf(undefined)).toEqual({ sql: "", parameters: [] });
  });

  it("a claim takes a row only when its rank is at most the claimer's and its pair is allowed", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("too-new", { depth: 9, ...build(5, "h1", "e1") }));
    await queue.saveIfAbsent(child("wrong-pair", { depth: 8, ...build(1, "h1", "e2") }));
    await queue.saveIfAbsent(child("hash-of-another", { depth: 7, ...build(1, "h2", "e1") }));
    await queue.saveIfAbsent(child("fits", { depth: 1, ...build(2, "h1", "e1") }));

    const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc(claimer(3, ["h1", "e1"]));

    expect(claimed).toMatchObject({ executionId: "fits" });
    expect(
      await queue.claimFirstByStatusQueuedOrderByDepthDesc(claimer(3, ["h1", "e1"])),
    ).toBeUndefined();
  });

  it("a row with no recorded build is claimed as before; a rank or entry NULL never passes (fail closed)", async () => {
    const queue = queueOf();
    await queue.saveIfAbsent(child("no-build", { depth: 1 }));
    await queue.saveIfAbsent(child("no-rank", { depth: 3, snapshotHash: "h1", entryKey: "e1" }));
    await queue.saveIfAbsent(child("no-entry", { depth: 2, snapshotHash: "h1", buildSequence: 1 }));

    const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc(claimer(9));

    expect(claimed).toMatchObject({ executionId: "no-build" });
    expect(
      await queue.claimFirstByStatusQueuedOrderByDepthDesc(claimer(9, ["h1", "e1"])),
    ).toBeUndefined();
  });

  it("the targeted claim and the isolated worker's listing honour the same clause", async () => {
    const queue = queueOf();
    const isolated = { placement: ChildPlacement.IsolatedWorker };
    await queue.saveIfAbsent(child("ok", { ...isolated, ...build(1, "h1", "e1") }));
    await queue.saveIfAbsent(child("no", { ...isolated, ...build(1, "h1", "e2") }));

    const listed = await queue.findQueuedIsolatedWorkerChildren(10, claimer(2, ["h1", "e1"]));

    expect(listed.map((one) => one.executionId)).toEqual(["ok"]);
    expect(
      await queue.claimIsolatedWorkerByTenantIdAndExecutionId(
        "default",
        "no",
        claimer(2, ["h1", "e1"]),
      ),
    ).toBeUndefined();
    expect(
      await queue.claimIsolatedWorkerByTenantIdAndExecutionId(
        "default",
        "ok",
        claimer(2, ["h1", "e1"]),
      ),
    ).toMatchObject({ executionId: "ok", status: ExecutionRecordStatus.Running });
  });
});

describe("the targeted claim of an isolated worker's child", () => {
  it("claims the child of its tenant, queued and isolated, once", async () => {
    const queue = queueOf();
    const isolated = { placement: ChildPlacement.IsolatedWorker };
    await queue.saveIfAbsent(child("same-id", { ...isolated, tenantId: "tenant-a" }));
    await queue.saveIfAbsent(child("same-id", { ...isolated, tenantId: "tenant-b" }));
    await queue.saveIfAbsent(child("general"));

    expect(
      await queue.claimIsolatedWorkerByTenantIdAndExecutionId("tenant-a", "general"),
    ).toBeUndefined();
    const claims = await Promise.all(
      [queueOf("a"), queueOf("b"), queueOf("c")].map((one) =>
        one.claimIsolatedWorkerByTenantIdAndExecutionId("tenant-a", "same-id"),
      ),
    );

    expect(claims.filter((one) => one !== undefined)).toHaveLength(1);
    expect(
      await rowsOf(
        "SELECT tenant_id, status FROM agboss_child_execution_queue WHERE execution_id = 'same-id' ORDER BY 1",
      ),
    ).toEqual([
      { tenant_id: "tenant-a", status: "running" },
      { tenant_id: "tenant-b", status: "queued" },
    ]);
  });

  it("the general claim skips an isolated worker's row and the row its own instance queued for another worker", async () => {
    const queue = queueOf("me");
    await queue.saveIfAbsent(
      child("isolated", { depth: 4, placement: ChildPlacement.IsolatedWorker }),
    );
    await queue.saveIfAbsent(child("mine", { depth: 3, excludeInstanceId: "me" }));
    await queue.saveIfAbsent(child("anyone", { depth: 2 }));

    expect(await queue.claimFirstByStatusQueuedOrderByDepthDesc()).toMatchObject({
      executionId: "anyone",
    });
    expect(await queue.claimFirstByStatusQueuedOrderByDepthDesc()).toBeUndefined();
    expect(await queueOf("other").claimFirstByStatusQueuedOrderByDepthDesc()).toMatchObject({
      executionId: "mine",
    });
  });
});
