import {
  ExecutionError,
  HoldReason,
  InterruptMode,
  StatusTrigger,
  ThreadStatus,
  type NewStatusTransition,
} from "@agboss/core";
import { seconds } from "@agboss/core/units";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import type { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { testDatabase } from "../support/database.js";
import { raw, rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { blockedBy } from "./queue-lock-support.js";

/**
 * An erased tree's marks on MySQL (agbossjs/agboss#1604): once `markErased` set `erased_at`, the eight
 * writes of the fence row that can carry a person's data are refused with `ExecutionError.Erased`,
 * naming the tree and the writer — nothing written, no history row; `markErased` clears the
 * framework's hold with the pause's reason and the directive, its epoch and the fence kept. The
 * refusal is decided under the row's lock: a write raced with an erasure in flight waits for it and
 * reads what it committed. The tenant is part of the row's key.
 */
const database = testDatabase();
const TENANT = "erased-marks";
const tree = (root: string, tenantId = TENANT) => ({ tenantId, rootExecutionId: root });
const REASON = "Alice Example, +1 555 0100";
const to = (
  thread: string,
  toStatus: ThreadStatus,
  trigger: StatusTrigger,
): NewStatusTransition => ({
  tenantId: TENANT,
  threadId: thread,
  toStatus,
  trigger,
  actor: "alice",
  reason: REASON,
});

/** The eight writes of an erased tree, each with what it would write, and the writer its refusal names. */
const WRITES: readonly (readonly [
  string,
  (leases: MySqlExecutionLeaseRepository, root: string) => Promise<unknown>,
])[] = [
  [
    "requestPause",
    (l, r) =>
      l.requestPause(
        tree(r),
        { mode: InterruptMode.Immediate, reason: REASON },
        to(r, ThreadStatus.Pausing, StatusTrigger.Pause),
      ),
  ],
  [
    "requestCancel",
    (l, r) => l.requestCancel(tree(r), to(r, ThreadStatus.Cancelling, StatusTrigger.Cancel)),
  ],
  ["requestCancel", (l, r) => l.requestCancel(tree(r), undefined, { expectedHoldEpoch: 1 })],
  [
    "requestStop",
    (l, r) =>
      l.requestStop(
        tree(r),
        InterruptMode.Immediate,
        to(r, ThreadStatus.Stopping, StatusTrigger.Stop),
      ),
  ],
  ["unpause", (l, r) => l.unpause(tree(r), to(r, ThreadStatus.Running, StatusTrigger.Unpause))],
  [
    "raiseFrameworkHold",
    (l, r) =>
      l.raiseFrameworkHold(
        tree(r),
        { reason: HoldReason.NoCompatibleBuild },
        to(r, ThreadStatus.Held, StatusTrigger.Hold),
      ),
  ],
  ["latchHoldLift", (l, r) => l.latchHoldLift(tree(r))],
  [
    "clearFrameworkHold",
    (l, r) => l.clearFrameworkHold(tree(r), to(r, ThreadStatus.Running, StatusTrigger.LiftHold)),
  ],
  ["clearSteer", (l, r) => l.clearSteer(tree(r), "s-1")],
];

const rowOf = async (root: string, tenantId = TENANT) =>
  (
    await rawRows(
      database.url(),
      `SELECT * FROM agboss_tree_fences WHERE tenant_id = '${tenantId}' AND root_execution_id = '${root}'`,
    )
  )[0];

const historyRowsOf = async (thread: string) =>
  rawRows(
    database.url(),
    `SELECT seq FROM agboss_thread_status_transitions WHERE tenant_id = '${TENANT}' AND thread_id = '${thread}'`,
  );

describe("the writes of an erased tree", () => {
  it.each(
    WRITES.map(([writer, write], at) => [`${writer} (${String(at)})`, writer, write, at] as const),
  )(
    "%s: ExecutionError.Erased naming the tree and the writer, never a value; the row as markErased left it, no history row",
    async (_name, writer, write, at) => {
      const root = `erased-${String(at)}`;
      const { leases } = marksOn(database);
      await leases.requestPause(tree(root), { mode: InterruptMode.AfterStep, reason: "before" });
      await leases.raiseFrameworkHold(tree(root), { reason: HoldReason.RequiredInputMissing });
      await leases.markErased(tree(root));
      const erased = await rowOf(root);

      const refused = await write(leases, root).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(refused).toBeInstanceOf(ExecutionError.Erased);
      expect(refused).toMatchObject({
        scopeKey: "write",
        tenantId: TENANT,
        leaseExecutionId: root,
        rootExecutionId: root,
        token: 0,
        effect: writer,
      });
      expect(JSON.stringify(refused)).not.toContain(REASON);
      expect(await rowOf(root)).toEqual(erased);
      expect(await historyRowsOf(root)).toEqual([]);
    },
  );

  it("writes that change only a row there is write nothing for a tree with none — no row seeded", async () => {
    const { leases } = marksOn(database);
    await leases.unpause(tree("no-row"));
    expect(await leases.latchHoldLift(tree("no-row"))).toBeUndefined();
    await leases.clearFrameworkHold(tree("no-row"));
    expect(await leases.clearSteer(tree("no-row"), "s")).toBeUndefined();
    expect(await leases.requestCancel(tree("no-row"), undefined, { expectedHoldEpoch: 0 })).toBe(
      false,
    );

    expect(await rowOf("no-row")).toBeUndefined();
  });

  it("the tenant: another tenant's erased row of the same root refuses nothing here", async () => {
    const { leases } = marksOn(database);
    await leases.markErased(tree("shared", "other-tenant"));

    for (const [, write] of WRITES) await write(leases, "shared");

    expect(await rowOf("shared")).toMatchObject({ erased_at: null, is_externally_paused: 0 });
    expect(await rowOf("shared", "other-tenant")).toMatchObject({ cancel_requested_at: null });
  });
});

describe("markErased and the framework's hold", () => {
  it("clears the hold in its own write — reason, build and times — keeping its epoch and the fence", async () => {
    const { leases } = marksOn(database);
    await leases.acquire(TENANT, "held", seconds(30));
    await leases.raiseFrameworkHold(tree("held"), {
      reason: HoldReason.NoCompatibleBuild,
      heldByBuildId: "b-1",
    });
    await leases.latchHoldLift(tree("held"));

    expect(await leases.markErased(tree("held"))).toBe(true);

    expect(await rowOf("held")).toMatchObject({
      hold_reason: null,
      hold_build: null,
      held_at: null,
      lift_at: null,
      hold_epoch: 1,
      fenced_through_token: 1,
    });
  });

  it("a hold an older instance put back on an erased row is cleared by the next markErased", async () => {
    const { leases } = marksOn(database);
    await leases.markErased(tree("held-again"));
    await raw(
      database.url(),
      `UPDATE agboss_tree_fences SET hold_reason = 'no-compatible-build', held_at = 1, hold_build = 'b'
       WHERE tenant_id = '${TENANT}' AND root_execution_id = 'held-again'`,
    );

    expect(await leases.markErased(tree("held-again"))).toBe(false);

    expect(await rowOf("held-again")).toMatchObject({
      hold_reason: null,
      held_at: null,
      hold_build: null,
    });
    expect((await leases.listFrameworkHolds({ tenantId: TENANT, limit: 10 })).items).toEqual([]);
  });
});

/** A transaction of its own that sets `erased_at` on the row (as phase 2's mark does) and stays open. */
async function erasureInFlight(root: string) {
  const connection = await mysql.createConnection({ uri: database.url() });
  await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
  await connection.query("START TRANSACTION");
  await connection.query(
    `UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = '${TENANT}' AND root_execution_id = ?`,
    [root],
  );
  const [rows] = await connection.query("SELECT CONNECTION_ID() AS id");
  const id = (rows as { id: number }[])[0]?.id ?? -1;
  const end = async (outcome: "COMMIT" | "ROLLBACK") => {
    await connection.query(outcome);
    await connection.end();
  };
  return { id, end };
}

describe("a late write and an erasure in flight: the decision is the one under the row's lock", () => {
  it.each([
    ["a pause (its row seeded and locked)", "requestPause", true],
    ["a pause (its row seeded and locked)", "requestPause", false],
    ["a hold's clear (its row locked, never seeded)", "clearFrameworkHold", true],
    ["a hold's clear (its row locked, never seeded)", "clearFrameworkHold", false],
  ] as const)(
    "%s waits; the erasure %s → refused, else written",
    async (_name, writer, isCommitted) => {
      const root = `race-${writer}-${String(isCommitted)}`;
      const { leases } = marksOn(database);
      await leases.raiseFrameworkHold(tree(root), { reason: HoldReason.NoCompatibleBuild });
      const inFlight = await erasureInFlight(root);

      const write =
        writer === "requestPause"
          ? leases.requestPause(tree(root), { mode: InterruptMode.AfterStep, reason: REASON })
          : leases.clearFrameworkHold(tree(root));
      const settled = write.then(
        () => "written",
        (error: unknown) => error,
      );
      const waited = await blockedBy(database.url(), inFlight.id, settled);
      await inFlight.end(isCommitted ? "COMMIT" : "ROLLBACK");

      expect(waited).toBe(true);
      if (isCommitted) expect(await settled).toBeInstanceOf(ExecutionError.Erased);
      else expect(await settled).toBe("written");
      const row = await rowOf(root);
      if (writer === "requestPause")
        expect(row).toMatchObject({ is_externally_paused: isCommitted ? 0 : 1 });
      else expect(row).toMatchObject({ hold_reason: isCommitted ? "no-compatible-build" : null });
    },
  );
});
