import { InterruptMode, StatusTrigger, ThreadStatus, type NewStatusTransition } from "@agboss/core";
import {
  ClusterLeaseSyncOutcome,
  MirroredLeaseState,
  type ExecutionLease,
} from "@agboss/core/stores";
import { hours } from "@agboss/core/units";
import mysql from "mysql2/promise";
import { describe, expect, it, vi } from "vitest";
import { testDatabase } from "../support/database.js";
import { rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { waitSeen } from "../support/service-locks.js";

/**
 * The stop and pause marks and the cluster mirror on the tree's rows (agbossjs/agboss#1341b, #1341c,
 * #1321e), past the contract: each mark is one transaction with its thread's history row, the fence
 * only rises and is never cleared, and the mirror writes a cluster's lease in one transaction that
 * keeps the marks. The database row is the authority (D6).
 */
const database = testDatabase();

const TREE = (root: string) => ({ tenantId: "default", rootExecutionId: root });

const change = (
  thread: string,
  toStatus: ThreadStatus,
  trigger: StatusTrigger,
): NewStatusTransition => ({ tenantId: "default", threadId: thread, toStatus, trigger });

const fenceRow = async (root: string) =>
  (
    await rawRows(
      database.url(),
      `SELECT * FROM agboss_tree_fences WHERE tenant_id = 'default' AND root_execution_id = '${root}'`,
    )
  )[0];

describe("the stop mark", () => {
  it("is on the tree's fence row before the first take, escalates after-step to immediate and never back", async () => {
    const { leases } = marksOn(database);

    await leases.requestStop(TREE("stop-1"), InterruptMode.AfterStep);
    expect(await leases.stopOf(TREE("stop-1"))).toEqual({ mode: InterruptMode.AfterStep });
    await leases.requestStop(TREE("stop-1"), InterruptMode.Immediate);
    await leases.requestStop(TREE("stop-1"), InterruptMode.AfterStep);

    expect(await leases.stopOf(TREE("stop-1"))).toEqual({ mode: InterruptMode.Immediate });
    expect(await fenceRow("stop-1")).toMatchObject({ stop_mode: "immediate" });
    expect(await leases.stopOf(TREE("never"))).toBeUndefined();
    const taken = await leases.acquire("default", "stop-1", hours(1));
    expect(taken).toMatchObject({ token: 1 });
    expect(taken?.takenOverFrom).toBeUndefined();
    expect(await leases.stopOf(TREE("stop-1"))).toEqual({ mode: InterruptMode.Immediate });
  });

  it("keeps the time of the first request, whatever later ones come", async () => {
    const { leases, clock } = marksOn(database);
    await leases.requestStop(TREE("stop-time"), InterruptMode.AfterStep);
    const first = (await fenceRow("stop-time"))?.stop_requested_at;
    await clock.advance(hours(1));

    await leases.requestStop(TREE("stop-time"), InterruptMode.Immediate);

    expect(first).toBe(clock.now().getTime() - hours(1));
    expect((await fenceRow("stop-time"))?.stop_requested_at).toBe(first);
  });

  it("writes the history row in its own transaction, only when it set or escalated the mark", async () => {
    const { leases, records } = marksOn(database);
    const stopping = change("t-stop", ThreadStatus.Stopping, StatusTrigger.Stop);

    await leases.requestStop(TREE("stop-h"), InterruptMode.AfterStep, stopping);
    await leases.requestStop(TREE("stop-h"), InterruptMode.AfterStep, stopping);
    await leases.requestStop(TREE("stop-h"), InterruptMode.Immediate, stopping);

    const history = await records.statusHistory("default", "t-stop");
    expect(history.map((row) => [row.seq, row.toStatus, row.trigger])).toEqual([
      [1, ThreadStatus.Stopping, StatusTrigger.Stop],
    ]);
  });

  it("a history row that cannot be written rolls the mark back with it", async () => {
    const { leases } = marksOn(database);
    const raw = (sql: string) => rawRows(database.url(), sql);
    await raw("ALTER TABLE agboss_thread_status_transitions RENAME TO moved");
    try {
      await expect(
        leases.requestStop(
          TREE("stop-atomic"),
          InterruptMode.Immediate,
          change("t-atomic", ThreadStatus.Stopping, StatusTrigger.Stop),
        ),
      ).rejects.toThrow();
      expect(await fenceRow("stop-atomic")).toBeUndefined();
    } finally {
      await raw("ALTER TABLE moved RENAME TO agboss_thread_status_transitions");
    }
  });
});

describe("the external pause and its fence", () => {
  it("an immediate pause fences through the row's token; an after-step one fences nothing", async () => {
    const { leases } = marksOn(database);
    await leases.acquire("default", "pause-1", hours(1));

    await leases.requestPause(TREE("pause-1"), { mode: InterruptMode.AfterStep, reason: "look" });
    expect(await leases.pauseOf(TREE("pause-1"))).toEqual({
      pause: { reason: "look", mode: InterruptMode.AfterStep },
    });
    await leases.requestPause(TREE("pause-1"), { mode: InterruptMode.Immediate });

    expect(await leases.pauseOf(TREE("pause-1"))).toEqual({
      pause: { mode: InterruptMode.Immediate },
      fencedThroughToken: 1,
    });
  });

  it("the fence only rises: GREATEST of itself and the row's token, kept after the unpause", async () => {
    const { leases } = marksOn(database);
    const first = await leases.acquire("default", "pause-2", hours(1));
    await leases.requestPause(TREE("pause-2"), { mode: InterruptMode.Immediate });
    if (first !== undefined) await leases.release(first);
    const second = await leases.acquire("default", "pause-2", hours(1));
    expect(second).toMatchObject({ token: 2 });

    await leases.unpause(TREE("pause-2"));
    expect(await leases.pauseOf(TREE("pause-2"))).toEqual({ fencedThroughToken: 1 });
    await leases.requestPause(TREE("pause-2"), { mode: InterruptMode.Immediate });
    await leases.requestPause(TREE("pause-2"), { mode: InterruptMode.AfterStep });

    expect(await leases.pauseOf(TREE("pause-2"))).toEqual({
      pause: { mode: InterruptMode.Immediate },
      fencedThroughToken: 2,
    });
  });

  it("a lower root token never lowers the fence", async () => {
    const { leases } = marksOn(database);
    const first = await leases.acquire("default", "pause-low", hours(1));
    if (first === undefined) throw new Error("no lease");
    await leases.release(first);
    await leases.acquire("default", "pause-low", hours(1));
    await leases.requestPause(TREE("pause-low"), { mode: InterruptMode.Immediate });
    await rawRows(
      database.url(),
      "UPDATE agboss_execution_leases SET token = 1 WHERE root_execution_id = 'pause-low'",
    );

    await leases.requestPause(TREE("pause-low"), { mode: InterruptMode.Immediate });

    expect((await leases.pauseOf(TREE("pause-low"))).fencedThroughToken).toBe(2);
  });

  it("a pause with no reason after one with a reason names none", async () => {
    const { leases } = marksOn(database);
    await leases.requestPause(TREE("pause-reason"), { mode: InterruptMode.AfterStep, reason: "a" });

    await leases.requestPause(TREE("pause-reason"), { mode: InterruptMode.AfterStep });

    expect((await leases.pauseOf(TREE("pause-reason"))).pause).toEqual({
      mode: InterruptMode.AfterStep,
    });
  });

  it("unpause of a tree not paused is a no-op with no history row; a pause and its lift write one each", async () => {
    const { leases, records } = marksOn(database);
    const paused = change("t-pause", ThreadStatus.ExternallyPaused, StatusTrigger.Pause);
    const running = change("t-pause", ThreadStatus.Running, StatusTrigger.Unpause);

    await leases.unpause(TREE("pause-3"), running);
    await leases.requestPause(TREE("pause-3"), { mode: InterruptMode.AfterStep }, paused);
    await leases.requestPause(TREE("pause-3"), { mode: InterruptMode.AfterStep }, paused);
    await leases.unpause(TREE("pause-3"), running);

    expect((await records.statusHistory("default", "t-pause")).map((row) => row.toStatus)).toEqual([
      ThreadStatus.ExternallyPaused,
      ThreadStatus.Running,
    ]);
    expect(await fenceRow("pause-3")).toMatchObject({
      is_externally_paused: 0,
      external_pause_reason: null,
      external_pause_mode: null,
    });
  });

  it("an unpause clears the reason and mode of the pause, and the next pause starts clean", async () => {
    const { leases } = marksOn(database);
    await leases.requestPause(TREE("pause-4"), { mode: InterruptMode.Immediate, reason: "x" });
    await leases.unpause(TREE("pause-4"));

    await leases.requestPause(TREE("pause-4"), { mode: InterruptMode.AfterStep });

    expect((await leases.pauseOf(TREE("pause-4"))).pause).toEqual({
      mode: InterruptMode.AfterStep,
    });
  });
});

describe("markedOf", () => {
  it("answers the cancel, the stop and the pause of the row in one read", async () => {
    const { leases } = marksOn(database);
    await leases.acquire("default", "marked-1", hours(1));
    expect(await leases.markedOf(TREE("marked-1"))).toEqual({ isCancelRequested: false });
    await leases.requestCancel(TREE("marked-1"));
    await leases.requestStop(TREE("marked-1"), InterruptMode.AfterStep);
    await leases.requestPause(TREE("marked-1"), { mode: InterruptMode.Immediate, reason: "r" });

    expect(await leases.markedOf(TREE("marked-1"))).toEqual({
      isCancelRequested: true,
      stop: { mode: InterruptMode.AfterStep },
      pause: { reason: "r", mode: InterruptMode.Immediate },
      fencedThroughToken: 1,
    });
  });

  it("a tree of another tenant with the same root is its own", async () => {
    const { leases } = marksOn(database);
    await leases.requestCancel({ tenantId: "tenant-a", rootExecutionId: "shared" });

    expect(
      await leases.isCancelRequested({ tenantId: "tenant-b", rootExecutionId: "shared" }),
    ).toBe(false);
    expect(
      await leases.stopOf({ tenantId: "tenant-b", rootExecutionId: "shared" }),
    ).toBeUndefined();
    expect(await leases.pauseOf({ tenantId: "tenant-b", rootExecutionId: "shared" })).toEqual({});
  });

  it("the marks of a tree with a pause and no hold name no hold, not even an absent one", async () => {
    const { leases } = marksOn(database);
    await leases.requestPause(TREE("marks-plain"), { mode: InterruptMode.AfterStep, reason: "r" });

    expect(await leases.markedOf(TREE("marks-plain"))).toStrictEqual({
      isCancelRequested: false,
      pause: { mode: InterruptMode.AfterStep, reason: "r" },
    });
  });
});

describe("the cluster mirror (agbossjs/agboss#1321e)", () => {
  const leaseOf = (root: string, token: number, holder = "instance-1"): ExecutionLease => ({
    tenantId: "default",
    rootExecutionId: root,
    holderInstanceId: holder,
    token,
    expiresAt: new Date(0),
    remaining: 0 as ExecutionLease["remaining"],
  });

  it("writes the lease into the row, live for good, keeping the marks, never lowering the token", async () => {
    const { leases } = marksOn(database);
    await leases.requestStop(TREE("mirror-1"), InterruptMode.Immediate);
    await leases.requestPause(TREE("mirror-1"), { mode: InterruptMode.Immediate });

    expect(await leases.syncClusterLease(leaseOf("mirror-1", 3))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
    expect(await leases.syncClusterLease(leaseOf("mirror-1", 3))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
    expect(await leases.syncClusterLease(leaseOf("mirror-1", 2))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Behind,
      rowToken: 3,
    });
    expect(await leases.syncClusterLease(leaseOf("mirror-1", 3, "instance-2"))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Behind,
      rowToken: 3,
    });

    expect(await leases.mirroredLeaseOf(TREE("mirror-1"))).toEqual({
      token: 3,
      holderInstanceId: "instance-1",
      state: MirroredLeaseState.Held,
    });
    expect(await leases.markedOf(TREE("mirror-1"))).toMatchObject({
      stop: { mode: InterruptMode.Immediate },
      pause: { mode: InterruptMode.Immediate },
    });
  });

  it("the mirrored row is live for good, not yielded, not superseded, and a higher token overwrites a taken one", async () => {
    const { leases } = marksOn(database);
    const taken = await leases.acquire("default", "mirror-row", hours(1));
    if (taken === undefined) throw new Error("no lease");
    await leases.yield(taken);
    await rawRows(
      database.url(),
      "UPDATE agboss_execution_leases SET superseded = 1 WHERE root_execution_id = 'mirror-row'",
    );

    await leases.syncClusterLease(leaseOf("mirror-row", 5, "instance-2"));

    const [row] = await rawRows(
      database.url(),
      "SELECT holder_instance_id, token, released, yielded, superseded, finished, expires_at FROM agboss_execution_leases WHERE root_execution_id = 'mirror-row'",
    );
    expect(row).toMatchObject({
      holder_instance_id: "instance-2",
      token: 5,
      released: 0,
      yielded: 0,
      superseded: 0,
      finished: 0,
    });
    expect(Number(row?.expires_at)).toBeGreaterThan(Date.now() + 365 * 24 * 3600 * 1000);
  });

  it("a mirrored lease is for its own tenant and root only", async () => {
    const { leases } = marksOn(database);
    await leases.syncClusterLease(leaseOf("mirror-twin", 1));
    await leases.syncClusterLease({ ...leaseOf("mirror-twin", 1), tenantId: "other" });

    await leases.syncClusterLease(leaseOf("mirror-twin", 4));

    expect(
      await leases.mirroredLeaseOf({ tenantId: "other", rootExecutionId: "mirror-twin" }),
    ).toMatchObject({
      token: 1,
    });
    expect(await leases.mirroredLeaseOf(TREE("mirror-twin"))).toMatchObject({ token: 4 });
  });

  it("a reclaim under an immediate pause inherits its fence, a take that is none does not", async () => {
    const { leases } = marksOn(database);
    await leases.requestPause(TREE("mirror-take"), { mode: InterruptMode.Immediate });
    await leases.requestPause(TREE("mirror-reclaim"), { mode: InterruptMode.Immediate });

    await leases.syncClusterLease(leaseOf("mirror-take", 4), { isReclaim: false });
    await leases.syncClusterLease(leaseOf("mirror-reclaim", 4), { isReclaim: true });

    expect((await leases.pauseOf(TREE("mirror-take"))).fencedThroughToken).not.toBe(4);
    expect((await leases.pauseOf(TREE("mirror-reclaim"))).fencedThroughToken).toBe(4);
  });

  it("a reclaim of a lease the row is ahead of changes no fence", async () => {
    const { leases } = marksOn(database);
    await leases.requestPause(TREE("mirror-behind"), { mode: InterruptMode.Immediate });
    await leases.syncClusterLease(leaseOf("mirror-behind", 5), { isReclaim: false });
    const fenced = (await leases.pauseOf(TREE("mirror-behind"))).fencedThroughToken;

    const behind = await leases.syncClusterLease(leaseOf("mirror-behind", 2), { isReclaim: true });

    expect(behind).toEqual({ outcome: ClusterLeaseSyncOutcome.Behind, rowToken: 5 });
    expect((await leases.pauseOf(TREE("mirror-behind"))).fencedThroughToken).toBe(fenced);
  });

  it("a sync of a tree with no row at all reports Behind at its own token only when the row is none", async () => {
    const { leases } = marksOn(database);

    expect(await leases.syncClusterLease(leaseOf("mirror-new", 2))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
    expect(await leases.mirroredLeaseOf(TREE("mirror-new"))).toMatchObject({ token: 2 });
  });

  it("a released row at the token is behind; the holder's own end, released or retired, keeps the others' rows", async () => {
    const { leases } = marksOn(database);
    await leases.syncClusterLease(leaseOf("mirror-2", 1));

    await leases.endClusterLease(leaseOf("mirror-2", 1, "instance-2"), { isRetired: false });
    expect((await leases.mirroredLeaseOf(TREE("mirror-2")))?.state).toBe(MirroredLeaseState.Held);
    await leases.endClusterLease(leaseOf("mirror-2", 1), { isRetired: false });
    expect((await leases.mirroredLeaseOf(TREE("mirror-2")))?.state).toBe(
      MirroredLeaseState.Released,
    );
    expect(await leases.syncClusterLease(leaseOf("mirror-2", 1))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Behind,
      rowToken: 1,
    });
    expect(await leases.syncClusterLease(leaseOf("mirror-2", 2))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
    await leases.endClusterLease(leaseOf("mirror-2", 2), { isRetired: true });

    expect((await leases.mirroredLeaseOf(TREE("mirror-2")))?.state).toBe(
      MirroredLeaseState.Retired,
    );
    expect(await leases.syncClusterLease(leaseOf("mirror-2", 9))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Retired,
    });
    expect(await leases.mirroredLeaseOf(TREE("no-row"))).toBeUndefined();
  });

  it("a seed row (a mark before the first take) is no lease row: the sync inserts, the mark stays", async () => {
    const { leases } = marksOn(database);
    await leases.requestCancel(TREE("mirror-3"));

    expect(await leases.syncClusterLease(leaseOf("mirror-3", 1))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
    expect(await leases.isCancelRequested(TREE("mirror-3"))).toBe(true);
  });

  it("the row's read is locked: a sync waits for a holder of the row and decides on what it committed", async () => {
    const { leases } = marksOn(database);
    await leases.syncClusterLease(leaseOf("mirror-locked", 3));
    const holder = await mysql.createConnection({ uri: database.url() });
    await holder.query("START TRANSACTION");
    await holder.query(
      "SELECT 1 FROM agboss_execution_leases WHERE root_execution_id = 'mirror-locked' FOR UPDATE",
    );
    await holder.query(
      "UPDATE agboss_execution_leases SET token = 9 WHERE root_execution_id = 'mirror-locked'",
    );

    const sync = leases.syncClusterLease(leaseOf("mirror-locked", 5));
    await waitSeen(database.url(), database.name());
    await holder.query("COMMIT");
    await holder.end();

    // the holder's token 9 is the row's: the lease at 5 is behind it, and the row is not lowered
    expect(await sync).toEqual({ outcome: ClusterLeaseSyncOutcome.Behind, rowToken: 9 });
    expect((await leases.mirroredLeaseOf(TREE("mirror-locked")))?.token).toBe(9);
  });

  it("a row gone between the sync's transaction and its read leaves the lease behind at its own token", async () => {
    const { leases, connection } = marksOn(database);
    await leases.syncClusterLease(leaseOf("mirror-gone", 5));
    const run = connection.pool.run.bind(connection.pool);
    vi.spyOn(connection.pool, "run").mockImplementation(async (sql, parameters) => {
      await rawRows(
        database.url(),
        "DELETE FROM agboss_execution_leases WHERE root_execution_id = 'mirror-gone'",
      );
      return run(sql, parameters);
    });

    const behind = await leases.syncClusterLease(leaseOf("mirror-gone", 2));

    expect(behind).toEqual({ outcome: ClusterLeaseSyncOutcome.Behind, rowToken: 2 });
  });
});
