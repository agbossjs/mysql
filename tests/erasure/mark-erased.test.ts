import { ErasureKind, InterruptMode } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { raw, rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { recordingOf } from "../support/steer-recordings.js";

/**
 * Phase 2's mark of a tree on MySQL (agbossjs/agboss#1453 decision 85, #1529): `markErased` sets
 * `erased_at` once, clears the free text (a pause's reason, a pending steer), fills the keys the row
 * lacked — and a row with nothing left to set is not written again. That last one is seen by a
 * trigger of the test's own database counting every UPDATE of the fence rows (InnoDB fires it for a
 * matched row even when no value changes), never by a timer.
 */
const database = testDatabase();
const TENANT = "mark-erased";
const tree = (root: string) => ({ tenantId: TENANT, rootExecutionId: root });

/** How many UPDATEs of `root`'s fence row the trigger counted. */
const writesOf = async (root: string): Promise<number> =>
  Number(
    (
      await rawRows(
        database.url(),
        `SELECT COUNT(*) AS n FROM test_fence_writes WHERE root_execution_id = '${root}'`,
      )
    )[0]?.n,
  );

const keysOf = async (root: string) =>
  (
    await rawRows(
      database.url(),
      `SELECT owner_id, thread_id, external_pause_reason, pending_steer, erased_at IS NOT NULL AS erased
       FROM agboss_tree_fences WHERE tenant_id = '${TENANT}' AND root_execution_id = '${root}'`,
    )
  )[0];

let isArmed = false;
/** The counter table and its trigger, once per file. */
async function armed(): Promise<void> {
  if (isArmed) return;
  isArmed = true;
  await raw(
    database.url(),
    "CREATE TABLE test_fence_writes (seq BIGINT AUTO_INCREMENT PRIMARY KEY, root_execution_id VARCHAR(255) NOT NULL)",
    `CREATE TRIGGER test_fence_writes_after_update AFTER UPDATE ON agboss_tree_fences FOR EACH ROW
       INSERT INTO test_fence_writes (root_execution_id) VALUES (NEW.root_execution_id)`,
  );
}

describe("markErased on the fence row", () => {
  it("sets erased_at once: true, then false and no second write", async () => {
    await armed();
    const { leases } = marksOn(database);
    await leases.requestCancel(tree("m-1"));
    const before = await writesOf("m-1");

    expect(await leases.markErased(tree("m-1"))).toBe(true);
    const once = await writesOf("m-1");
    expect(await leases.markErased(tree("m-1"))).toBe(false);
    expect(await leases.markErased({ ...tree("m-1") })).toBe(false);

    expect(once).toBe(before + 1);
    expect(await writesOf("m-1")).toBe(once);
    expect(await keysOf("m-1")).toMatchObject({ erased: 1 });
  });

  it("an erased row with a pause's reason or a pending steer is written again and cleared", async () => {
    await armed();
    const { leases } = marksOn(database);
    for (const root of ["m-reason", "m-steer"]) {
      await leases.requestCancel(tree(root));
      await leases.markErased(tree(root));
    }
    // what a write of an older instance could leave on an erased row
    await raw(
      database.url(),
      `UPDATE agboss_tree_fences SET external_pause_reason = 'pii reason' WHERE root_execution_id = 'm-reason'`,
      `UPDATE agboss_tree_fences SET pending_steer = '{}' WHERE root_execution_id = 'm-steer'`,
    );
    const [reasonWrites, steerWrites] = [await writesOf("m-reason"), await writesOf("m-steer")];

    expect(await leases.markErased(tree("m-reason"))).toBe(false);
    expect(await leases.markErased(tree("m-steer"))).toBe(false);

    expect(await writesOf("m-reason")).toBe(reasonWrites + 1);
    expect(await writesOf("m-steer")).toBe(steerWrites + 1);
    expect(await keysOf("m-reason")).toMatchObject({ external_pause_reason: null });
    expect(await keysOf("m-steer")).toMatchObject({ pending_steer: null });
  });

  it("an erased row lacking a key the call names takes it; one that has the key keeps its own, unwritten", async () => {
    await armed();
    const { leases } = marksOn(database);
    for (const root of ["m-owner", "m-thread"]) await leases.markErased(tree(root));
    const [ownerWrites, threadWrites] = [await writesOf("m-owner"), await writesOf("m-thread")];

    await leases.markErased({ ...tree("m-owner"), ownerId: "o-late" });
    await leases.markErased({ ...tree("m-thread"), threadId: "t-late" });
    const filled = [await writesOf("m-owner"), await writesOf("m-thread")];
    await leases.markErased({ ...tree("m-owner"), ownerId: "o-other" });
    await leases.markErased({ ...tree("m-thread"), threadId: "t-other" });

    expect(filled).toEqual([ownerWrites + 1, threadWrites + 1]);
    expect([await writesOf("m-owner"), await writesOf("m-thread")]).toEqual(filled);
    expect(await keysOf("m-owner")).toMatchObject({ owner_id: "o-late", thread_id: null });
    expect(await keysOf("m-thread")).toMatchObject({ owner_id: null, thread_id: "t-late" });
    const byOwner = await leases.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "o-late" },
      { limit: 10 },
    );
    expect(byOwner.items.map((one) => one.rootExecutionId)).toEqual(["m-owner"]);
  });

  it("a steer's directive goes with the first mark, in the same write", async () => {
    await armed();
    const { leases } = marksOn(database);
    await leases.requestPause(tree("m-first"), { mode: InterruptMode.AfterStep });
    await leases.recordSteer(tree("m-first"), recordingOf("s", "th", { tenantId: TENANT }));
    const writes = await writesOf("m-first");

    expect(await leases.markErased(tree("m-first"))).toBe(true);

    expect(await writesOf("m-first")).toBe(writes + 1);
    expect(await keysOf("m-first")).toMatchObject({ pending_steer: null, erased: 1 });
  });
});
