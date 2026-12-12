import { HoldReason, InterruptMode } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { marksOn } from "../support/mark-stores.js";

/**
 * The framework's hold on a real MySQL (agbossjs/agboss#1458, ADR-0040): its own slot beside the
 * operator's pause, raised once (the first reason stays, the epoch rises only on a new raise), fencing
 * the root's lease token, lifted in two steps (the latch keeps the first `liftAt`), listed by keyset.
 * The core's hold cases run in the conformance suite; this file pins what is the store's own.
 */
const database = testDatabase();

const tree = (root: string) => ({ tenantId: "acme", rootExecutionId: root });

describe("the framework hold on the tree's fence row", () => {
  it("raised once: the first reason and build stay, the epoch counts the raises, the fence rises", async () => {
    const { leases } = marksOn(database);
    const lease = await leases.acquire("acme", "held-1", seconds(60));
    expect(lease?.token).toBe(1);

    const first = await leases.raiseFrameworkHold(tree("held-1"), {
      reason: HoldReason.RequiredInputMissing,
      heldByBuildId: "build-a",
    });
    const again = await leases.raiseFrameworkHold(tree("held-1"), {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "build-b",
    });

    expect(again).toEqual(first);
    expect(first).toMatchObject({
      reason: HoldReason.RequiredInputMissing,
      heldByBuildId: "build-a",
      holdEpoch: 1,
      liftAt: null,
    });
    expect((await leases.pauseOf(tree("held-1"))).fencedThroughToken).toBe(1);
    expect((await leases.markedOf(tree("held-1"))).hold).toEqual(first);
  });

  it("a hold raised with no build names none", async () => {
    const { leases } = marksOn(database);

    const held = await leases.raiseFrameworkHold(tree("held-nobuild"), {
      reason: HoldReason.NoCompatibleBuild,
    });

    expect(held).not.toHaveProperty("heldByBuildId");
    expect((await leases.pauseOf(tree("held-nobuild"))).hold).not.toHaveProperty("heldByBuildId");
  });

  it("a lift latches once, clearing keeps the epoch, and a new raise counts the next epoch", async () => {
    const { leases, clock } = marksOn(database);
    await leases.raiseFrameworkHold(tree("held-2"), { reason: HoldReason.NoCompatibleBuild });
    const latched = await leases.latchHoldLift(tree("held-2"));
    await clock.advance(seconds(5));
    const retried = await leases.latchHoldLift(tree("held-2"));
    expect(latched?.liftAt).not.toBeNull();
    expect(retried?.liftAt).toBe(latched?.liftAt);

    await leases.clearFrameworkHold(tree("held-2"));
    expect((await leases.markedOf(tree("held-2"))).hold).toBeUndefined();
    expect(await leases.latchHoldLift(tree("held-2"))).toBeUndefined();

    const next = await leases.raiseFrameworkHold(tree("held-2"), {
      reason: HoldReason.NoCompatibleBuild,
    });
    expect(next.holdEpoch).toBe(2);
    expect(next.liftAt).toBeNull();
  });

  it("a latch of a tree that is not held, or has no row, writes no time and answers none", async () => {
    const { leases } = marksOn(database);
    await leases.requestCancel(tree("held-plain"));

    expect(await leases.latchHoldLift(tree("held-plain"))).toBeUndefined();
    expect(await leases.latchHoldLift(tree("held-norow"))).toBeUndefined();
    expect(await leases.markedOf(tree("held-plain"))).toStrictEqual({ isCancelRequested: true });
  });

  it("the operator's pause and the hold are two slots: lifting one leaves the other", async () => {
    const { leases } = marksOn(database);
    await leases.raiseFrameworkHold(tree("held-3"), { reason: HoldReason.RestoredValueInvalid });
    await leases.requestPause(tree("held-3"), { mode: InterruptMode.AfterStep, reason: "by hand" });

    await leases.unpause(tree("held-3"));
    expect((await leases.pauseOf(tree("held-3"))).hold?.reason).toBe(
      HoldReason.RestoredValueInvalid,
    );
    await leases.clearFrameworkHold(tree("held-3"));
    expect((await leases.pauseOf(tree("held-3"))).hold).toBeUndefined();
  });

  it("held trees are listed by keyset in byte order, filtered by tenant, reason and build", async () => {
    const { leases } = marksOn(database);
    for (const root of ["list-b", "list-a", "list-B"])
      await leases.raiseFrameworkHold(tree(root), {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "list-build",
      });

    const first = await leases.listFrameworkHolds({ limit: 2, heldByBuildId: "list-build" });
    const second = await leases.listFrameworkHolds({
      limit: 2,
      heldByBuildId: "list-build",
      after: first.next,
    });

    expect(first.items.map((one) => one.rootExecutionId)).toEqual(["list-B", "list-a"]);
    expect(second.items.map((one) => one.rootExecutionId)).toEqual(["list-b"]);
    expect(second.next).toBeUndefined();
    expect(
      await leases.listFrameworkHolds({
        limit: 5,
        reason: HoldReason.CheckpointUnreadable,
        heldByBuildId: "list-build",
      }),
    ).toEqual({ items: [] });
  });
});
