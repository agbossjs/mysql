import { ExecutionError, IdempotencyRunStatus, InterruptMode } from "@agboss/core";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours } from "@agboss/core/units";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { checkCancel, checkNotErased, checkTreeNotErased } from "../../src/stores/cancel-fence.js";
import { testDatabase } from "../support/database.js";
import { heldWork } from "../support/held-write.js";
import { rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { neverWaited, waitSeen } from "../support/service-locks.js";

/**
 * agbossjs/agboss#909, #1117 on MySQL: the cancel's fence is the lock of the tree's fence row (a
 * root's key holds it through its fence, a child's `FOR SHARE` through its cancel check, #1302). A
 * cancel waits for the tree's open fencing transaction — the write lands first —, and a fencing
 * transaction that starts while a cancel holds the row waits for it and reads the committed mark:
 * refused. Never the write landing after the cancel answered. The waits are the server's own
 * (`performance_schema.data_lock_waits`), looked at without a timer, and are the stores' statements.
 */
const database = testDatabase();

const keyOf = (root: string, token: number, name = "charge") =>
  effectKeyForTesting({
    scopeKey: `default:${root}`,
    tenantId: "default",
    leaseExecutionId: root,
    token,
    idempotencyKey: `${root}:charge-action:1:${name}`,
    name,
  });

const treeOf = (root: string) => ({ tenantId: "default", rootExecutionId: root });

/** Whether the tree's fence row carries a committed cancel mark (read on a connection of its own). */
async function isMarked(root: string): Promise<boolean> {
  return (
    (
      await rawRows(
        database.url(),
        `SELECT 1 FROM agboss_tree_fences WHERE tenant_id = 'default' AND root_execution_id = '${root}' AND cancel_requested_at IS NOT NULL`,
      )
    ).length > 0
  );
}

describe("agbossjs/agboss#909, #1117: the cancel's fence is the tree's fence row's lock", () => {
  it("a cancel waits for the tree's open fencing transaction: the write lands first, the next is refused", async () => {
    const root = "root-cancel-1";
    const { effects, leases } = marksOn(database);
    const other = marksOn(database, "instance-2");
    const lease = await leases.acquire("default", root, hours(1));
    const writer = heldWork();

    const write = effects.runOnce(keyOf(root, lease?.token ?? 0), writer.work);
    await writer.entered;
    const cancel = other.leases.requestCancel(treeOf(root));

    await waitSeen(database.url(), database.name());
    expect(await isMarked(root)).toBe(false);
    writer.release();
    const written = await write;
    await cancel;

    expect(written.status).toBe(IdempotencyRunStatus.Ran);
    expect(await isMarked(root)).toBe(true);
    const later = await effects
      .runOnce(keyOf(root, lease?.token ?? 0, "later"), () => ({ receipt: "r2" }))
      .catch((error: unknown) => error);
    expect(later).toBeInstanceOf(ExecutionError.CancelFenced);
  });

  it("a fencing transaction that starts while a cancel holds the tree's fence row waits for it and reads the committed mark", async () => {
    const root = "root-cancel-2";
    const { effects, leases } = marksOn(database);
    const lease = await leases.acquire("default", root, hours(1));
    // a cancel in progress: the tree's fence row locked, the mark not yet written
    const holder = await mysql.createConnection({ uri: database.url() });
    try {
      await holder.query("START TRANSACTION");
      await holder.query(
        `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES ('default', '${root}')`,
      );
      const write = effects
        .runOnce(keyOf(root, lease?.token ?? 0), () => ({ receipt: "r1" }))
        .catch((error: unknown) => error);

      // the write cannot pass its cancel check: it waits for the row's lock
      await waitSeen(database.url(), database.name());
      await holder.query(
        `UPDATE agboss_tree_fences SET cancel_requested_at = 1 WHERE tenant_id = 'default' AND root_execution_id = '${root}'`,
      );
      await holder.query("COMMIT");

      expect(await write).toBeInstanceOf(ExecutionError.CancelFenced);
    } finally {
      await holder.end();
    }
  });

  it("a child's open fencing transaction holds its root's row although the root never had one: a cancel of the root waits for it", async () => {
    const { effects, leases } = marksOn(database);
    const other = marksOn(database, "instance-2");
    const child = await leases.acquire("default", "child-race", hours(1));
    const key = effectKeyForTesting({
      scopeKey: "default:child-race",
      tenantId: "default",
      leaseExecutionId: "child-race",
      rootExecutionId: "root-never-held",
      token: child?.token ?? 0,
      idempotencyKey: "child-race:charge-action:1:charge",
      name: "charge",
    });
    const writer = heldWork();

    const write = effects.runOnce(key, writer.work);
    await writer.entered;
    const cancel = other.leases.requestCancel(treeOf("root-never-held"));

    // the root's seed row is the child's to share until its transaction ends
    await waitSeen(database.url(), database.name());
    expect(await isMarked("root-never-held")).toBe(false);
    writer.release();
    expect((await write).status).toBe(IdempotencyRunStatus.Ran);
    await cancel;
    expect(await isMarked("root-never-held")).toBe(true);
  });

  it("agbossjs/agboss#1302: a child's open fencing transaction holds its root's existing row for share: the root's cancel commits only after the child's write", async () => {
    const root = "root-held-1302";
    const { effects, leases } = marksOn(database);
    const other = marksOn(database, "instance-2");
    await leases.acquire("default", root, hours(1));
    await leases.requestPause(treeOf(root), { mode: InterruptMode.AfterStep });
    const child = await leases.acquire("default", "child-1302", hours(1));
    const keyFor = (name: string) =>
      effectKeyForTesting({
        scopeKey: "default:child-1302",
        tenantId: "default",
        leaseExecutionId: "child-1302",
        rootExecutionId: root,
        token: child?.token ?? 0,
        idempotencyKey: `child-1302:charge-action:1:${name}`,
        name,
      });
    const writer = heldWork();

    const write = effects.runOnce(keyFor("charge"), writer.work);
    await writer.entered;
    const cancel = other.leases.requestCancel(treeOf(root));

    await waitSeen(database.url(), database.name());
    expect(await isMarked(root)).toBe(false);
    writer.release();
    expect((await write).status).toBe(IdempotencyRunStatus.Ran);
    await cancel;

    expect(await isMarked(root)).toBe(true);
    const later = await effects
      .runOnce(keyFor("later"), () => ({ receipt: "r2" }))
      .catch((error: unknown) => error);
    expect(later).toBeInstanceOf(ExecutionError.CancelFenced);
  });

  it("a cancel of one tree never waits for another tree's open transaction", async () => {
    const { effects, leases } = marksOn(database);
    const lease = await leases.acquire("default", "root-cancel-3", hours(1));
    const writer = heldWork();
    const write = effects.runOnce(keyOf("root-cancel-3", lease?.token ?? 0), writer.work);
    await writer.entered;

    await leases.requestCancel(treeOf("root-cancel-4"));

    expect(await neverWaited(database.url(), database.name(), 20)).toBe(true);
    writer.release();
    expect((await write).status).toBe(IdempotencyRunStatus.Ran);
  });
});

describe("agbossjs/agboss#1117: the cancel's mark is permanent", () => {
  /** The roots of those named whose fence row carries a mark. */
  async function marksOf(roots: readonly string[]): Promise<readonly string[]> {
    const rows = await rawRows(
      database.url(),
      `SELECT root_execution_id FROM agboss_tree_fences WHERE cancel_requested_at IS NOT NULL
       AND root_execution_id IN (${roots.map((root) => `'${root}'`).join(", ")}) ORDER BY 1`,
    );
    return rows.map((row) => String(row.root_execution_id));
  }

  it.each([
    ["the fenced effects' sweep", "effects"],
    ["the outbound calls' sweep", "calls"],
  ] as const)(
    "%s lifts no mark — of a retired tree, a live one, a tree never acquired — at any age",
    async (_, sweeper) => {
      const { effects, leases, calls } = marksOn(database);
      const over = `root-over-${sweeper}`;
      const alive = `root-alive-${sweeper}`;
      const never = `root-never-${sweeper}`;
      const finished = await leases.acquire("default", over, hours(1));
      await leases.acquire("default", alive, hours(1));
      for (const root of [over, alive, never]) await leases.requestCancel(treeOf(root));
      if (finished !== undefined) await leases.retire(finished);
      const farFuture = new Date(Date.now() + hours(24 * 365));

      if (sweeper === "effects") await effects.deleteExpired(farFuture);
      else await calls.deleteExpired(farFuture);

      expect(await marksOf([over, alive, never])).toEqual([alive, never, over].sort());
    },
  );

  it("a cancel before the first acquire writes a seed row only: the first acquire is token 1, no takeover, and the mark stays", async () => {
    const { leases } = marksOn(database);
    const root = "root-seed";

    await leases.requestCancel(treeOf(root));
    const taken = await leases.acquire("default", root, hours(1));

    expect(taken).toMatchObject({ token: 1 });
    expect(taken?.takenOverFrom).toBeUndefined();
    expect(await marksOf([root])).toEqual([root]);
  });

  it("a cancel's mark keeps the time of the first request and is never cleared", async () => {
    const { leases, clock } = marksOn(database);
    await leases.requestCancel(treeOf("root-once"));
    const first = (
      await rawRows(
        database.url(),
        "SELECT cancel_requested_at AS at FROM agboss_tree_fences WHERE root_execution_id = 'root-once'",
      )
    )[0]?.at;
    await clock.advance(hours(1));

    await leases.requestCancel(treeOf("root-once"));

    expect(first).toBe(clock.now().getTime() - hours(1));
    expect(
      (
        await rawRows(
          database.url(),
          "SELECT cancel_requested_at AS at FROM agboss_tree_fences WHERE root_execution_id = 'root-once'",
        )
      )[0]?.at,
    ).toBe(first);
  });

  it("a child's check seeds its root's row when there is none, and a cancel of that root is then refused for the child", async () => {
    const { effects, leases } = marksOn(database);
    const child = await leases.acquire("default", "child-1", hours(1));
    const keyFor = (name: string) =>
      effectKeyForTesting({
        scopeKey: "default:child-1",
        tenantId: "default",
        leaseExecutionId: "child-1",
        rootExecutionId: "root-of-child",
        token: child?.token ?? 0,
        idempotencyKey: `child-1:charge-action:1:${name}`,
        name,
      });

    expect((await effects.runOnce(keyFor("charge"), () => ({ receipt: "r1" }))).status).toBe(
      IdempotencyRunStatus.Ran,
    );
    expect(await marksOf(["root-of-child"])).toEqual([]);
    expect(
      await rawRows(
        database.url(),
        "SELECT 1 FROM agboss_tree_fences WHERE root_execution_id = 'root-of-child'",
      ),
    ).toHaveLength(1);
    await leases.requestCancel(treeOf("root-of-child"));
    const later = await effects
      .runOnce(keyFor("later"), () => ({ receipt: "r2" }))
      .catch((error: unknown) => error);

    expect(later).toBeInstanceOf(ExecutionError.CancelFenced);
  });
});

describe("a write on an erased tree", () => {
  const erase = (tenantId: string, root: string) =>
    rawRows(
      database.url(),
      `UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = '${tenantId}' AND root_execution_id = '${root}'`,
    );

  it("a fenced write of an erased tree is refused, its work never run; another tenant's tree of the same root is not erased", async () => {
    const { effects, leases } = marksOn(database);
    const lease = await leases.acquire("default", "root-erased", hours(1));
    await leases.requestCancel({ tenantId: "other", rootExecutionId: "root-erased" });
    await erase("other", "root-erased");
    await leases.requestCancel(treeOf("root-erased"));
    await leases.acquire("default", "root-never", hours(1));
    let runs = 0;
    const ran = await effects.runOnce(keyOf("root-never", 1), () => {
      runs += 1;
      return { receipt: "r" };
    });
    expect(ran.status).toBe(IdempotencyRunStatus.Ran);
    await erase("default", "root-erased");

    const refused = await effects
      .runOnce(keyOf("root-erased", lease?.token ?? 0), () => {
        runs += 1;
        return { receipt: "r" };
      })
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ExecutionError.Erased);
    expect(runs).toBe(1);
  });

  it("checkTreeNotErased refuses an erased tree with the tree's keys, its token 0 and the writer's name", async () => {
    const { leases, connection } = marksOn(database);
    await leases.requestCancel({ tenantId: "fh-4", rootExecutionId: "gone" });
    await erase("fh-4", "gone");

    const refused = connection.pool.inTransaction((client) =>
      checkTreeNotErased(client, { tenantId: "fh-4", rootExecutionId: "gone" }, "someWrite"),
    );

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refused).rejects.toMatchObject({
      message: expect.stringContaining("someWrite") as string,
      details: {
        scopeKey: "write",
        tenantId: "fh-4",
        leaseExecutionId: "gone",
        rootExecutionId: "gone",
        token: 0,
        effect: "someWrite",
      },
    });
  });

  it("checkTreeNotErased lets a live tree, and one with no row, by", async () => {
    const { leases, connection } = marksOn(database);
    await leases.requestCancel({ tenantId: "fh-5", rootExecutionId: "live" });

    for (const root of ["live", "no-row"])
      await expect(
        connection.pool.inTransaction((client) =>
          checkTreeNotErased(client, { tenantId: "fh-5", rootExecutionId: root }, "w"),
        ),
      ).resolves.toBeUndefined();
  });

  it("checkNotErased refuses an erased tree with the key's own names, and lets a live one by", async () => {
    const { leases, connection } = marksOn(database);
    await leases.acquire("fh-7", "r1", hours(1));
    const key = effectKeyForTesting({
      scopeKey: "fh-7:r1",
      tenantId: "fh-7",
      leaseExecutionId: "r1",
      token: 1,
      idempotencyKey: "r1:charge:1",
      name: "charge",
    });
    const check = () => connection.pool.inTransaction((client) => checkNotErased(client, key));
    await expect(check()).resolves.toBeUndefined();
    await erase("fh-7", "r1");

    const refused = check();

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refused).rejects.toMatchObject({
      details: {
        tenantId: "fh-7",
        leaseExecutionId: "r1",
        rootExecutionId: "r1",
        effect: "charge",
      },
    });
  });
});

describe("a pause's fence on a root's own key and on a child's", () => {
  const fenceKey = (leaseRoot: string, root: string | undefined, token: number) =>
    effectKeyForTesting({
      scopeKey: `default:${leaseRoot}`,
      tenantId: "default",
      leaseExecutionId: leaseRoot,
      ...(root === undefined ? {} : { rootExecutionId: root }),
      token,
      idempotencyKey: `${leaseRoot}:charge-action:1`,
      name: "charge",
    });

  it("a write of the root's own lease at or below the fenced token is stale, above it is not", async () => {
    const { leases, connection } = marksOn(database);
    await leases.acquire("default", "fenced-own", hours(1));
    await leases.requestPause(treeOf("fenced-own"), { mode: InterruptMode.Immediate });
    const check = (token: number) =>
      connection.pool.inTransaction((client) =>
        checkCancel(client, fenceKey("fenced-own", undefined, token)),
      );

    // the fence is token 1: a write at 1 (or at 0) is refused, one at 2 passes whatever the lease row says
    await expect(check(1)).rejects.toMatchObject({ code: "execution.paused.fenced" });
    await expect(check(0)).rejects.toMatchObject({ code: "execution.paused.fenced" });
    await expect(check(2)).resolves.toBeUndefined();
  });

  it("a child's write is stale while the root's current token is the fenced one, and not after the root moved on", async () => {
    const { leases, connection } = marksOn(database);
    await leases.acquire("default", "fenced-root", hours(1));
    await leases.requestPause(treeOf("fenced-root"), { mode: InterruptMode.Immediate });
    const check = () =>
      connection.pool.inTransaction((client) =>
        checkCancel(client, fenceKey("fenced-child", "fenced-root", 9)),
      );

    await expect(check()).rejects.toMatchObject({ code: "execution.paused.fenced" });
    await rawRows(
      database.url(),
      "UPDATE agboss_execution_leases SET token = 2 WHERE root_execution_id = 'fenced-root'",
    );
    await expect(check()).resolves.toBeUndefined();
  });
});
