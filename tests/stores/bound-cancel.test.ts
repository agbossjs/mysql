import { HoldReason, StatusTrigger, ThreadStatus, type NewStatusTransition } from "@agboss/core";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { blockedBy } from "./queue-lock-support.js";

/**
 * The bound cancel on MySQL (agbossjs/agboss#1552): `requestCancel(tree, transition, { expectedHoldEpoch })`
 * marks the tree only while its fence row holds it — a hold, no lift latched, the epoch the caller saw —
 * decided under the row's lock; on a miss nothing is written: no seed row, no mark, no history row. Each
 * guard and the tenant have a case that fails without it; the lock, a transaction holding the row while
 * it lifts the hold, committed or rolled back.
 */
const database = testDatabase();

const tree = (root: string, tenantId = "acme") => ({ tenantId, rootExecutionId: root });
const cancelling = (tenantId: string, thread: string): NewStatusTransition => ({
  tenantId,
  threadId: thread,
  toStatus: ThreadStatus.Cancelling,
  trigger: StatusTrigger.Cancel,
});

const fenceRowsOf = (tenantId: string, root: string) =>
  rawRows(
    database.url(),
    `SELECT cancel_requested_at IS NOT NULL AS marked FROM agboss_tree_fences
     WHERE tenant_id = '${tenantId}' AND root_execution_id = '${root}'`,
  );

/** A held tree at epoch 1 (a lease on it, so its fence is real). */
async function heldTree(root: string, tenantId = "acme") {
  const stores = marksOn(database);
  const hold = await stores.leases.raiseFrameworkHold(tree(root, tenantId), {
    reason: HoldReason.NoCompatibleBuild,
  });
  return { ...stores, hold };
}

describe("a bound cancel decides on the fence row", () => {
  it("held at the epoch, unlifted: marked, its history row written once; a repeat answers true and writes none", async () => {
    const { leases, records, hold } = await heldTree("bound-1");
    expect(hold.holdEpoch).toBe(1);

    const first = await leases.requestCancel(tree("bound-1"), cancelling("acme", "th-1"), {
      expectedHoldEpoch: 1,
    });
    const again = await leases.requestCancel(tree("bound-1"), cancelling("acme", "th-1"), {
      expectedHoldEpoch: 1,
    });

    expect([first, again]).toEqual([true, true]);
    expect(await leases.isCancelRequested(tree("bound-1"))).toBe(true);
    expect((await records.statusHistory("acme", "th-1")).map((row) => row.toStatus)).toEqual([
      ThreadStatus.Cancelling,
    ]);
  });

  it.each([
    ["another epoch", { epoch: 2, lift: false, clear: false }],
    ["a lift latched", { epoch: 1, lift: true, clear: false }],
    ["the hold cleared (its epoch kept)", { epoch: 1, lift: false, clear: true }],
  ])("%s: false, no mark, no history row", async (_name, change) => {
    const root = `bound-miss-${String(change.epoch)}-${String(change.lift)}-${String(change.clear)}`;
    const { leases, records } = await heldTree(root);
    if (change.lift) await leases.latchHoldLift(tree(root));
    if (change.clear) await leases.clearFrameworkHold(tree(root));

    const answer = await leases.requestCancel(tree(root), cancelling("acme", root), {
      expectedHoldEpoch: change.epoch,
    });

    expect(answer).toBe(false);
    expect(await fenceRowsOf("acme", root)).toEqual([{ marked: 0 }]);
    expect(await records.statusHistory("acme", root)).toEqual([]);
  });

  it("a tree with no fence row: false, and no row is seeded", async () => {
    const { leases } = marksOn(database);

    const answer = await leases.requestCancel(tree("bound-none"), cancelling("acme", "x"), {
      expectedHoldEpoch: 0,
    });

    expect(answer).toBe(false);
    expect(await fenceRowsOf("acme", "bound-none")).toEqual([]);
  });

  it("the tenant: another tenant's held tree of the same root at the same epoch does not answer for it", async () => {
    await heldTree("bound-shared", "tenant-a");
    const { leases } = marksOn(database);
    await leases.requestCancel(tree("bound-shared", "tenant-b"));

    // tenant-b's row is there, cancelled, never held; tenant-a's is held at epoch 1
    const answer = await leases.requestCancel(tree("bound-shared", "tenant-c"), undefined, {
      expectedHoldEpoch: 1,
    });
    const other = await leases.requestCancel(tree("bound-shared", "tenant-b"), undefined, {
      expectedHoldEpoch: 0,
    });

    expect([answer, other]).toEqual([false, false]);
    expect(await fenceRowsOf("tenant-c", "bound-shared")).toEqual([]);
    expect(await fenceRowsOf("tenant-a", "bound-shared")).toEqual([{ marked: 0 }]);
  });
});

/** A transaction of its own that latches the tree's lift (its row locked) and stays open. */
async function liftingInFlight(root: string) {
  const connection = await mysql.createConnection({ uri: database.url() });
  await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
  await connection.query("START TRANSACTION");
  await connection.query(
    "UPDATE agboss_tree_fences SET lift_at = 1 WHERE tenant_id = 'acme' AND root_execution_id = ?",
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

describe("a bound cancel and a lift in flight: the decision is the one under the row's lock", () => {
  it.each([
    ["committed", "COMMIT", false],
    ["rolled back", "ROLLBACK", true],
  ] as const)(
    "the cancel waits for the lift's transaction; the lift %s → the cancel answers %s",
    async (_name, outcome, expected) => {
      const root = `bound-race-${outcome}`;
      const { leases } = await heldTree(root);
      const lifting = await liftingInFlight(root);

      const cancel = leases.requestCancel(tree(root), undefined, { expectedHoldEpoch: 1 });
      const waited = await blockedBy(database.url(), lifting.id, cancel);
      await lifting.end(outcome);

      expect(waited).toBe(true);
      expect(await cancel).toBe(expected);
      expect(await fenceRowsOf("acme", root)).toEqual([{ marked: expected ? 1 : 0 }]);
    },
  );
});
