import { ErasureInProgressError, ErasureKind, ExecutionError } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { marksOn } from "../support/mark-stores.js";
import { recordingOf } from "../support/steer-recordings.js";

/**
 * The erasure's side of a pending directive on MySQL (agbossjs/agboss#1529, #1471): the core's
 * `execution-lease-steer-erasure.cases.ts` restated — the core defines those three cases but its
 * published lease contract does not run them (nor exports them), so the store runs them here on two
 * instances. A steer is refused while an erasure blocks its keys (the call's or the row's) and for good
 * once the tree is erased; phase 2's `markErased` clears the directive; a seeded row keeps the keys the
 * steer named so an erasure by owner or thread finds the tree.
 */
const database = testDatabase();

const TENANT = "steer-erasure";
const tree = (root: string) => ({ tenantId: TENANT, rootExecutionId: root });
const steerOf = (steerId: string) =>
  recordingOf(steerId, "thread-1", { owner: "owner-1", tenantId: TENANT });
const OWN_TENANT = "steer-erasure-keys";
const ownTree = (root: string) => ({ tenantId: OWN_TENANT, rootExecutionId: root });
const ownSteerOf = (steerId: string) =>
  recordingOf(steerId, "thread-1", { owner: "owner-1", tenantId: OWN_TENANT });
const instances = () => [marksOn(database, "i-1").leases, marksOn(database, "i-2").leases] as const;

describe("a pending steer and the erasure", () => {
  it("a block of the owner refuses the steer, nothing written; an erased tree refuses it for good; markErased clears it", async () => {
    const [first, second] = instances();
    const root = tree("e-1");
    await first.recordSteer(root, steerOf("s-1"));
    await second.openErasure({
      jobId: "job-e1",
      selector: { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "owner-1" },
      options: "{}",
    });

    await expect(first.recordSteer(root, steerOf("s-2"))).rejects.toBeInstanceOf(
      ErasureInProgressError,
    );
    expect((await first.pendingSteerOf(root))?.steerId).toBe("s-1");
    await second.cancelErasure("job-e1");
    await second.markErased(root);

    expect(await first.pendingSteerOf(root)).toBeUndefined();
    await expect(first.recordSteer(root, steerOf("s-3"))).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    expect(await first.pendingSteerOf(root)).toBeUndefined();
  });

  it("a steer on a tree with no row keeps the owner and thread it names; a row's own keys are never replaced", async () => {
    // a tenant of its own: the other cases' trees name owner-1 too
    const [first, second] = instances();
    await first.recordSteer(ownTree("e-2"), ownSteerOf("s-1"));

    const byOwner = await second.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: OWN_TENANT, ownerId: "owner-1" },
      { limit: 10 },
    );
    const byThread = await second.treesOfScope(
      { kind: ErasureKind.Thread, tenantId: OWN_TENANT, threadId: "thread-1" },
      { limit: 10 },
    );
    expect(byOwner.items.map((found) => found.rootExecutionId)).toEqual(["e-2"]);
    expect(byThread.items.map((found) => found.rootExecutionId)).toEqual(["e-2"]);
    await second.markErased({ ...ownTree("e-2"), ownerId: "owner-1", threadId: "thread-1" });
    expect(await first.pendingSteerOf(ownTree("e-2"))).toBeUndefined();

    await first.claimExecutionId({
      executionId: "e-2b",
      tenantId: OWN_TENANT,
      ownerId: "owner-0",
      threadId: "thread-0",
    });
    await first.recordSteer(ownTree("e-2b"), ownSteerOf("s-2"));
    const kept = await second.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: OWN_TENANT, ownerId: "owner-0" },
      { limit: 10 },
    );
    expect(kept.items).toEqual([
      expect.objectContaining({ ...ownTree("e-2b"), ownerId: "owner-0", threadId: "thread-0" }),
    ]);
  });

  it("the row's owner or thread blocks a steer naming others; the steer's own owner blocks it on another's row", async () => {
    const [first, second] = instances();
    const root = tree("e-3");
    await first.claimExecutionId({
      executionId: "e-3",
      tenantId: TENANT,
      ownerId: "owner-kept",
      threadId: "thread-kept",
    });
    const selectors = [
      { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "owner-kept" },
      { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "owner-1" },
      { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "thread-kept" },
    ] as const;

    for (const [at, selector] of selectors.entries()) {
      await second.openErasure({ jobId: `job-e3-${String(at)}`, selector, options: "{}" });
      await expect(first.recordSteer(root, steerOf(`s-${String(at)}`))).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );
      await second.cancelErasure(`job-e3-${String(at)}`);
    }

    expect(await first.pendingSteerOf(root)).toBeUndefined();
    expect((await first.recordSteer(root, steerOf("s-last"))).superseded).toBeUndefined();
  });
});
