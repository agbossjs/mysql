import { ErasureInProgressError, ErasureKind, ExecutionError, InterruptMode } from "@agboss/core";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { openedErasure } from "../../src/stores/erasure/erasure-jobs.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, lockWaitSeen, rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { rejectionOf } from "../support/migrations.js";
import { blockedBy } from "./queue-lock-support.js";
import { recordingOf } from "../support/steer-recordings.js";

/**
 * The steer's races on MySQL (agbossjs/agboss#1529), each proven on the server's lock graph
 * (`performance_schema.data_lock_waits`), never a timer: a recording waits for a transaction that holds
 * the tree's fence row (a cancel or phase 2's `markErased` in flight) and reads its committed mark; it
 * waits for an erasure opening (the tenant's lock, exclusive) and reads its block. Raced with no seam,
 * an erasure and a recording never leave a directive on an erased tree, and of two claims one wins.
 */
const database = testDatabase();

const tree = (root: string) => ({ tenantId: "acme", rootExecutionId: root });

/** A transaction of its own that runs `statement` on the tree's fence row (locking it) and stays open. */
async function fenceWriteInFlight(statement: string, root: string) {
  const connection = await mysql.createConnection({ uri: database.url() });
  await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
  await connection.query("START TRANSACTION");
  await connection.query(
    `UPDATE agboss_tree_fences SET ${statement} WHERE tenant_id = 'acme' AND root_execution_id = ?`,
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

/** A promise and the function that settles it: a step held open by the test itself. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const pendingOf = async (root: string) =>
  (
    await rawRows(
      database.url(),
      `SELECT pending_steer FROM agboss_tree_fences WHERE tenant_id = 'acme' AND root_execution_id = '${root}'`,
    )
  )[0]?.pending_steer;

describe("a recording and a fence write in flight: the recording reads the committed row", () => {
  it.each([
    ["a cancel", "cancel_requested_at = 1", ExecutionError.AlreadyTerminal],
    ["phase 2's erasure", "erased_at = 1", ExecutionError.Erased],
  ] as const)(
    "%s committed: the recording waited and is refused",
    async (_name, write, refusal) => {
      const root = `race-${write.slice(0, 6)}`;
      const { leases } = marksOn(database);
      await leases.requestPause(tree(root), { mode: InterruptMode.AfterStep });
      const inFlight = await fenceWriteInFlight(write, root);

      const recording = rejectionOf(leases.recordSteer(tree(root), recordingOf("s", "th")));
      const waited = await blockedBy(database.url(), inFlight.id, recording);
      await inFlight.end("COMMIT");

      expect(waited).toBe(true);
      expect(await recording).toBeInstanceOf(refusal);
      expect(await pendingOf(root)).toBeNull();
    },
  );

  it("rolled back: the recording waited, then wrote its directive", async () => {
    const { leases } = marksOn(database);
    await leases.requestPause(tree("race-back"), { mode: InterruptMode.AfterStep });
    const inFlight = await fenceWriteInFlight("erased_at = 1", "race-back");

    const recording = leases.recordSteer(tree("race-back"), recordingOf("s", "th"));
    const waited = await blockedBy(database.url(), inFlight.id, recording);
    await inFlight.end("ROLLBACK");

    expect(waited).toBe(true);
    await expect(recording).resolves.toEqual({ superseded: undefined });
    expect(await pendingOf("race-back")).not.toBeNull();
  });
});

describe("a recording and an erasure opening in flight (the tenant's lock, exclusive)", () => {
  it.each([
    ["commits its block: the recording waited and is refused", true],
    ["rolls back: the recording waited, then wrote", false],
  ])("the opening %s", async (_name, isCommitted) => {
    const root = `race-open-${String(isCommitted)}`;
    const thread = `th-open-${String(isCommitted)}`;
    const { leases } = marksOn(database);
    await leases.claimExecutionId({ executionId: root, tenantId: "acme", threadId: thread });
    const { pool } = connectionTo(database.url());
    const release = gate();
    const entered = gate();
    const opening = pool.inTransaction(async (session) => {
      const request = {
        jobId: `job-${root}`,
        selector: { kind: ErasureKind.Thread, tenantId: "acme", threadId: thread },
        options: "{}",
      } as const;
      await openedErasure(session, request, 0);
      entered.open();
      await release.opened;
      if (!isCommitted) throw new Error("the opening rolls back");
    });
    await entered.opened;

    const recording = leases.recordSteer(tree(root), recordingOf("s", thread)).then(
      () => "recorded",
      (error: unknown) => error,
    );
    await lockWaitSeen(database.url());
    release.open();
    await opening.catch(() => undefined);

    if (isCommitted) expect(await recording).toBeInstanceOf(ErasureInProgressError);
    else expect(await recording).toBe("recorded");
    expect((await pendingOf(root)) === null).toBe(isCommitted);
  });
});

describe("raced with no seam", () => {
  it("an erasure of the tree and a recording never leave a directive on it", async () => {
    // one pool per instance for every round
    const [one, two] = [marksOn(database, "i-1"), marksOn(database, "i-2")];
    for (let round = 0; round < 15; round += 1) {
      const root = `race-erase-${String(round)}`;
      const results = await Promise.allSettled([
        one.leases.recordSteer(tree(root), recordingOf("s", "th")),
        two.leases.markErased(tree(root)),
      ]);
      expect(results[1].status).toBe("fulfilled");
      if (results[0].status === "rejected")
        expect(results[0].reason).toBeInstanceOf(ExecutionError.Erased);
      expect(await pendingOf(root)).toBeNull();
    }
  });

  it("of two claims of one directive by two calls, exactly one is first; the other gets none", async () => {
    // one pool per instance for every round
    const [one, two] = [marksOn(database, "i-1"), marksOn(database, "i-2")];
    for (let round = 0; round < 15; round += 1) {
      const root = `race-claim-${String(round)}`;
      await one.leases.recordSteer(tree(root), recordingOf("s", "th"));
      const claims = await Promise.all([
        one.leases.claimSteer(tree(root), "s", "call-a"),
        two.leases.claimSteer(tree(root), "s", "call-b"),
      ]);
      expect(claims.filter((claim) => claim?.isFirst === true)).toHaveLength(1);
      expect(claims.filter((claim) => claim === undefined)).toHaveLength(1);
      const winner = claims.find((claim) => claim !== undefined)?.steer.claimKey;
      expect((await one.leases.pendingSteerOf(tree(root)))?.claimKey).toBe(winner);
    }
  });

  it("a claim and a clear: a cleared directive is gone, whichever came first", async () => {
    // one pool per instance for every round
    const [one, two] = [marksOn(database, "i-1"), marksOn(database, "i-2")];
    for (let round = 0; round < 15; round += 1) {
      const root = `race-clear-${String(round)}`;
      await one.leases.recordSteer(tree(root), recordingOf("s", "th"));
      const [claim, cleared] = await Promise.all([
        one.leases.claimSteer(tree(root), "s", "call-a"),
        two.leases.clearSteer(tree(root), "s"),
      ]);
      expect(cleared?.steerId).toBe("s");
      // the claim before the clear: the clear returns the claimed directive; after it: no claim
      expect(cleared?.claimKey).toBe(claim?.steer.claimKey);
      expect(await pendingOf(root)).toBeNull();
    }
  });
});
