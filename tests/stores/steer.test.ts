import {
  ErasureInProgressError,
  ErasureKind,
  ExecutionError,
  HoldReason,
  InterruptMode,
  StatusTrigger,
  ThreadStatus,
} from "@agboss/core";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { rejectionOf } from "../support/migrations.js";
import { recordingOf } from "../support/steer-recordings.js";

/**
 * The pending steer on MySQL's fence row (agbossjs/agboss#1529): what a recording writes (the
 * directive, the keys a seeded row lacked, the status row that keeps the thread's status), what refuses
 * it and in which order — nothing written on a refusal — what a claim and a clear decide, and a row
 * this version did not write. The core's steer cases run in the conformance suite; this file pins the
 * store's own columns and the tenant.
 */
const database = testDatabase();

const tree = (root: string, tenantId = "acme") => ({ tenantId, rootExecutionId: root });

const rowOf = async (root: string, tenantId = "acme") =>
  (
    await rawRows(
      database.url(),
      `SELECT owner_id, thread_id, pending_steer FROM agboss_tree_fences
       WHERE tenant_id = '${tenantId}' AND root_execution_id = '${root}'`,
    )
  )[0];

describe("a recording on the fence row", () => {
  it("seeds the row with the keys it names, writes the directive as JSON text, and a steer status row keeping the status", async () => {
    const { leases, records } = marksOn(database);
    await leases.requestPause(
      tree("s-1"),
      { mode: InterruptMode.AfterStep },
      {
        tenantId: "acme",
        threadId: "th-s1",
        toStatus: ThreadStatus.ExternallyPaused,
        trigger: StatusTrigger.Pause,
      },
    );

    const recorded = await leases.recordSteer(
      tree("s-1"),
      recordingOf("st-1", "th-s1", { owner: "o-1" }),
    );

    expect(recorded).toEqual({ superseded: undefined });
    const row = await rowOf("s-1");
    expect(row).toMatchObject({ owner_id: "o-1", thread_id: "th-s1" });
    expect(JSON.parse(String(row?.pending_steer))).toEqual(recordingOf("st-1", "th-s1").steer);
    const history = await records.statusHistory("acme", "th-s1");
    expect(history.at(-1)).toMatchObject({
      fromStatus: ThreadStatus.ExternallyPaused,
      toStatus: ThreadStatus.ExternallyPaused,
      trigger: StatusTrigger.Steer,
      actor: "ann",
      reason: "st-1",
    });
  });

  it("keeps the row's own keys; an unclaimed directive is superseded, a claimed one is not", async () => {
    const { leases } = marksOn(database);
    await leases.claimExecutionId({
      executionId: "s-2",
      tenantId: "acme",
      ownerId: "own",
      threadId: "th-own",
    });

    await leases.recordSteer(tree("s-2"), recordingOf("a", "th-other", { owner: "other" }));
    const second = await leases.recordSteer(tree("s-2"), recordingOf("b", "th-other"));
    await leases.claimSteer(tree("s-2"), "b", "call-1");
    const third = await leases.recordSteer(tree("s-2"), recordingOf("c", "th-other"));

    expect(await rowOf("s-2")).toMatchObject({ owner_id: "own", thread_id: "th-own" });
    expect(second.superseded?.steerId).toBe("a");
    expect(third.superseded).toBeUndefined();
    expect((await leases.pendingSteerOf(tree("s-2")))?.steerId).toBe("c");
  });

  it("claims once and replays for the same key; clears only the steer it names", async () => {
    const { leases } = marksOn(database);
    await leases.recordSteer(tree("s-3"), recordingOf("x", "th-s3"));

    const first = await leases.claimSteer(tree("s-3"), "x", "k1");
    const replay = await leases.claimSteer(tree("s-3"), "x", "k1");
    const other = await leases.claimSteer(tree("s-3"), "x", "k2");
    const wrongId = await leases.claimSteer(tree("s-3"), "y", "k1");
    const notCleared = await leases.clearSteer(tree("s-3"), "y");
    const cleared = await leases.clearSteer(tree("s-3"), "x");

    expect([first?.isFirst, replay?.isFirst, other, wrongId]).toEqual([
      true,
      false,
      undefined,
      undefined,
    ]);
    expect(first?.steer.claimKey).toBe("k1");
    expect(notCleared).toBeUndefined();
    expect(cleared).toMatchObject({ steerId: "x", claimKey: "k1" });
    expect(await rowOf("s-3")).toMatchObject({ pending_steer: null });
    expect(await leases.claimSteer(tree("no-row"), "x", "k")).toBeUndefined();
    expect(await leases.clearSteer(tree("no-row"), "x")).toBeUndefined();
    expect(await rowOf("no-row")).toBeUndefined();
  });

  it("the tenant: another tenant's directive on the same root is neither read, claimed nor cleared", async () => {
    const { leases } = marksOn(database);
    await leases.recordSteer(tree("s-4", "t-a"), recordingOf("only-a", "th", { tenantId: "t-a" }));
    await leases.requestCancel(tree("s-4", "t-b"));

    expect(await leases.pendingSteerOf(tree("s-4", "t-b"))).toBeUndefined();
    expect(await leases.claimSteer(tree("s-4", "t-b"), "only-a", "k")).toBeUndefined();
    expect(await leases.clearSteer(tree("s-4", "t-b"), "only-a")).toBeUndefined();
    expect((await leases.pendingSteerOf(tree("s-4", "t-a")))?.claimKey).toBeUndefined();
  });

  it("a directive this version did not write is StoreError.UnreadableRecord naming the tree, never the text", async () => {
    const { leases } = marksOn(database);
    await leases.recordSteer(tree("s-5"), recordingOf("z", "th-s5"));
    await rawRows(
      database.url(),
      'UPDATE agboss_tree_fences SET pending_steer = \'{"steerId":"z","secret":"pii"}\' WHERE root_execution_id = \'s-5\'',
    );

    const refused = await rejectionOf(leases.pendingSteerOf(tree("s-5")));

    expect(refused).toMatchObject({ kind: "unreadable-record" });
    expect(String(refused)).toContain("s-5");
    expect(String(refused)).toContain("pending steer");
    expect(String(refused)).not.toContain("pii");
  });
});

describe("what refuses a recording, in Decision 46's order, writing nothing", () => {
  it("erased beats a block, a block beats a cancel, a cancel or stop beats a hold", async () => {
    const { leases, records } = marksOn(database);
    const erased = tree("r-erased");
    await leases.requestCancel(erased);
    await leases.markErased({ ...erased, threadId: "th-r" });
    await leases.openErasure({
      jobId: "job-r",
      selector: { kind: ErasureKind.Thread, tenantId: "acme", threadId: "th-r" },
      options: "{}",
    });
    const blocked = tree("r-blocked");
    await leases.requestCancel(blocked);
    const cancelled = tree("r-cancelled");
    await leases.requestCancel(cancelled);
    await leases.raiseFrameworkHold(cancelled, { reason: HoldReason.NoCompatibleBuild });
    const stopped = tree("r-stopped");
    await leases.requestStop(stopped, InterruptMode.AfterStep);
    const held = tree("r-held");
    await leases.raiseFrameworkHold(held, { reason: HoldReason.NoCompatibleBuild });

    const refusals = await Promise.all(
      [erased, blocked, cancelled, stopped, held].map((one) =>
        // the erased and the blocked tree name the blocked thread; the others a free one
        rejectionOf(
          leases.recordSteer(
            one,
            recordingOf("s", [erased, blocked].includes(one) ? "th-r" : "th-free"),
          ),
        ),
      ),
    );

    expect(refusals[0]).toBeInstanceOf(ExecutionError.Erased);
    expect(refusals[0]).toMatchObject({
      scopeKey: "steer",
      tenantId: "acme",
      leaseExecutionId: "r-erased",
      rootExecutionId: "r-erased",
      token: 0,
      effect: "recordSteer",
    });
    expect(refusals[1]).toBeInstanceOf(ErasureInProgressError);
    expect(refusals[2]).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(refusals[3]).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(refusals[4]).toBeInstanceOf(ExecutionError.Held);
    expect(String(refusals[2])).toContain(
      "the execution is being cancelled: it takes no directive",
    );
    expect(String(refusals[3])).toContain("the execution is being stopped: it takes no directive");
    expect(String(refusals[4])).toContain(
      "the execution is held by the framework: lift the hold before steering it",
    );
    const rows = await rawRows(
      database.url(),
      "SELECT pending_steer, thread_id FROM agboss_tree_fences WHERE root_execution_id LIKE 'r-%'",
    );
    expect(rows.every((row) => row.pending_steer === null)).toBe(true);
    expect(rows.filter((row) => row.thread_id === "th-r")).toHaveLength(1);
    expect(await records.statusHistory("acme", "th-r")).toEqual([]);
    expect(await records.statusHistory("acme", "th-free")).toEqual([]);
  });

  it("a block of the owner the row keeps refuses a steer that names no owner", async () => {
    const { leases } = marksOn(database);
    await leases.claimExecutionId({
      executionId: "r-kept",
      tenantId: "acme",
      ownerId: "kept-owner",
    });
    await leases.openErasure({
      jobId: "job-kept",
      selector: { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "kept-owner" },
      options: "{}",
    });

    const refused = await rejectionOf(
      leases.recordSteer(tree("r-kept"), recordingOf("s", "th-free")),
    );

    expect(refused).toBeInstanceOf(ErasureInProgressError);
    expect(await rowOf("r-kept")).toMatchObject({ pending_steer: null, thread_id: null });
  });
});
