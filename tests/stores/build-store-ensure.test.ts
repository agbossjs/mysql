/**
 * agbossjs/agboss#1628 — `ensureSnapshot` beside a sweep of the snapshots, on a real server: a root is queued by an instance no sweep can
 * see alive, so the snapshot it names is saved again after its row is committed. Whichever of the two transactions is first, the
 * other waits for it, and the snapshot of a queued root is there when both are over.
 */
import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureSnapshot } from "../../src/stores/builds/build-registration.js";
import { mysqlBuildStore } from "../../src/stores/builds/mysql-build-store.js";
import { MySqlRootExecutionQueueRepository } from "../../src/stores/mysql-root-execution-queue.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { heldOpen, holdSnapshotSweep } from "../support/held-snapshot-sweep.js";
import { connectionTo } from "../support/record-stores.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { TestApplicationContext } from "../support/application-context.js";

const database = testDatabase();
beforeEach(() => truncateAll(database.url()));

const APP = "ensure-app";
const SINCE = new Date("2100-01-01T00:00:00.000Z").getTime();
const SNAPSHOT = {
  application: APP,
  snapshotHash: "h-queued",
  snapshotFormatVersion: 2,
  payload: '{"build":"queued"}',
};
const queued = (executionId: string): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "w",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
  buildId: "b-queued",
  snapshotHash: SNAPSHOT.snapshotHash,
  buildSequence: 1,
});

/** The build store and the root queue of one instance. */
function instance() {
  const connection = connectionTo(database.url());
  const clock = new VirtualClock();
  return {
    connection,
    builds: mysqlBuildStore(() => connection.pool, clock),
    queue: new MySqlRootExecutionQueueRepository(
      connection,
      clock,
      new TestApplicationContext(),
      new RecordingLogger(),
    ),
  };
}

describe("ensureSnapshot", () => {
  it("saves a snapshot that is gone, once, and moves no rank", async () => {
    const { builds } = instance();
    await builds.registerBuild({ ...SNAPSHOT, buildId: "b-queued", workflowConfigs: {} });
    const ranks = await builds.listBuilds(APP);
    expect(await builds.sweepSnapshots(APP, SINCE)).toBe(1);

    await builds.ensureSnapshot(SNAPSHOT);
    await builds.ensureSnapshot({ ...SNAPSHOT, payload: "another" });

    const { snapshotHash, snapshotFormatVersion, payload } = SNAPSHOT;
    expect(await builds.listSnapshots(APP)).toEqual([
      { snapshotHash, snapshotFormatVersion, payload },
    ]);
    expect(await builds.listBuilds(APP)).toEqual(ranks);
  });

  it("a root queued beside a sweep that has read the queues: the call waits for the sweep, then saves the snapshot it removed", async () => {
    const { builds, queue, connection } = instance();
    await builds.registerBuild({ ...SNAPSHOT, buildId: "b-queued", workflowConfigs: {} });
    const sweep = await holdSnapshotSweep(connection, database.url(), APP, SINCE);

    expect(await queue.enqueue(queued("r-1"))).toMatchObject({ kind: "enqueued" });
    const ensured = builds.ensureSnapshot(SNAPSHOT);
    const first = await Promise.race([
      ensured.then(() => "ensured"),
      sweep.blocked().then(() => "waits"),
    ]);
    await sweep.commit();
    await ensured;

    expect(first).toBe("waits");
    expect((await builds.listSnapshots(APP)).map((one) => one.snapshotHash)).toEqual(["h-queued"]);
    expect(await builds.sweepSnapshots(APP, SINCE)).toBe(0);
  });

  it("a call still open: another call does not wait for it, a sweep does, and keeps the snapshot", async () => {
    const { builds, queue, connection } = instance();
    await builds.registerBuild({ ...SNAPSHOT, buildId: "b-queued", workflowConfigs: {} });
    await queue.enqueue(queued("r-1"));
    const held = await heldOpen(connection, database.url(), (client) =>
      ensureSnapshot(client, SNAPSHOT, new Date()),
    );

    await builds.ensureSnapshot(SNAPSHOT);
    const swept = builds.sweepSnapshots(APP, SINCE);
    const first = await Promise.race([
      swept.then(() => "swept"),
      held.blocked().then(() => "waits"),
    ]);
    await held.commit();

    expect(first).toBe("waits");
    expect(await swept).toBe(0);
    expect((await builds.listSnapshots(APP)).map((one) => one.snapshotHash)).toEqual(["h-queued"]);
  });
});
