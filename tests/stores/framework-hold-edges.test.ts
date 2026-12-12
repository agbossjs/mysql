import { HoldReason, InterruptMode, StatusTrigger, ThreadStatus } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { holdOfRow } from "../../src/stores/framework-hold.js";
import { testDatabase } from "../support/database.js";
import { rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";

/**
 * The edges of the framework hold and of the history rows it writes (agbossjs/agboss#1458): the hold
 * a row carries, its raise and clear writing the thread's status once, and a page of held trees
 * ending where the limit does.
 */
const database = testDatabase();
const tree = (tenantId: string, root: string) => ({ tenantId, rootExecutionId: root });
const transitionsOf = (tenantId: string) =>
  rawRows(
    database.url(),
    `SELECT seq, to_status, status_trigger, actor FROM agboss_thread_status_transitions WHERE tenant_id = '${tenantId}' ORDER BY thread_id, seq`,
  );

describe("holdOfRow", () => {
  const row = {
    hold_reason: HoldReason.NoCompatibleBuild,
    hold_build: "b-1",
    held_at: 5,
    lift_at: 9,
    hold_epoch: 2,
  };

  it("a row with a reason and a time is a hold, its build named only when it has one", () => {
    expect(holdOfRow(row)).toStrictEqual({
      reason: HoldReason.NoCompatibleBuild,
      heldByBuildId: "b-1",
      heldAt: 5,
      liftAt: 9,
      holdEpoch: 2,
    });
    expect(holdOfRow({ ...row, hold_build: null })).toStrictEqual({
      reason: HoldReason.NoCompatibleBuild,
      heldAt: 5,
      liftAt: 9,
      holdEpoch: 2,
    });
  });

  it("a row lacking either its reason or its time is no hold", () => {
    expect(holdOfRow({ ...row, hold_reason: null })).toBeUndefined();
    expect(holdOfRow({ ...row, held_at: null })).toBeUndefined();
    expect(holdOfRow({ ...row, hold_reason: null, held_at: null })).toBeUndefined();
  });
});

describe("a hold and the thread's status", () => {
  const status = (
    tenantId: string,
    thread: string,
    toStatus: ThreadStatus,
    trigger: StatusTrigger,
  ) => ({ tenantId, threadId: thread, toStatus, trigger, actor: "ann" });

  it("a raise writes its transition once, a raise on a held tree none, a clear writes its own once and a clear of nothing none", async () => {
    const { leases } = marksOn(database);
    const held = tree("fh-1", "r1");
    const hold = (reason: HoldReason) => ({ reason });

    await leases.raiseFrameworkHold(
      held,
      hold(HoldReason.NoCompatibleBuild),
      status("fh-1", "th", ThreadStatus.Running, StatusTrigger.Start),
    );
    await leases.raiseFrameworkHold(
      held,
      hold(HoldReason.NoCompatibleBuild),
      status("fh-1", "th", ThreadStatus.Held, StatusTrigger.Hold),
    );
    await leases.clearFrameworkHold(
      held,
      status("fh-1", "th", ThreadStatus.Paused, StatusTrigger.LiftHold),
    );
    await leases.clearFrameworkHold(
      held,
      status("fh-1", "th", ThreadStatus.Finished, StatusTrigger.Finish),
    );
    await leases.clearFrameworkHold(
      tree("fh-1", "never"),
      status("fh-1", "th2", ThreadStatus.Running, StatusTrigger.Start),
    );

    expect(
      (await transitionsOf("fh-1")).map((one) => [one.seq, one.to_status, one.status_trigger]),
    ).toEqual([
      [1, "running", "start"],
      [2, "paused", "lift-hold"],
    ]);
    expect(
      await rawRows(
        database.url(),
        "SELECT hold_reason, hold_build, held_at, lift_at, hold_epoch FROM agboss_tree_fences WHERE tenant_id = 'fh-1' AND root_execution_id = 'r1'",
      ),
    ).toEqual([
      { hold_reason: null, hold_build: null, held_at: null, lift_at: null, hold_epoch: 1 },
    ]);
  });

  it("a hold cleared with no transition writes none, and a transition with an actor keeps it, one without keeps none", async () => {
    const { leases } = marksOn(database);
    await leases.raiseFrameworkHold(tree("fh-2", "r1"), { reason: HoldReason.NoCompatibleBuild });
    await leases.clearFrameworkHold(tree("fh-2", "r1"));
    await leases.raiseFrameworkHold(
      tree("fh-2", "r2"),
      { reason: HoldReason.NoCompatibleBuild },
      status("fh-2", "th-a", ThreadStatus.Running, StatusTrigger.Start),
    );
    await leases.raiseFrameworkHold(
      tree("fh-2", "r3"),
      { reason: HoldReason.NoCompatibleBuild },
      {
        tenantId: "fh-2",
        threadId: "th-b",
        toStatus: ThreadStatus.Running,
        trigger: StatusTrigger.Start,
      },
    );

    expect((await transitionsOf("fh-2")).map((one) => [one.to_status, one.actor])).toEqual([
      ["running", "ann"],
      ["running", null],
    ]);
  });

  it("a hold cleared with a transition on a tree held by another tenant's twin writes it for its own only", async () => {
    const { leases } = marksOn(database);
    await leases.raiseFrameworkHold(tree("fh-twin-a", "r"), {
      reason: HoldReason.NoCompatibleBuild,
    });
    await leases.raiseFrameworkHold(tree("fh-twin-b", "r"), {
      reason: HoldReason.NoCompatibleBuild,
    });

    await leases.clearFrameworkHold(
      tree("fh-twin-a", "r"),
      status("fh-twin-a", "th", ThreadStatus.Running, StatusTrigger.LiftHold),
    );

    expect((await leases.pauseOf(tree("fh-twin-b", "r"))).hold?.reason).toBe(
      HoldReason.NoCompatibleBuild,
    );
    expect((await leases.pauseOf(tree("fh-twin-a", "r"))).hold).toBeUndefined();
  });
});

describe("a page of held trees", () => {
  it("names the next page only when more are held than the limit, and sends no limit's worth of trees twice", async () => {
    const { leases } = marksOn(database);
    for (const root of ["p1", "p2", "p3"])
      await leases.raiseFrameworkHold(tree("fh-3", root), { reason: HoldReason.NoCompatibleBuild });

    const exact = await leases.listFrameworkHolds({ tenantId: "fh-3", limit: 3 });
    const short = await leases.listFrameworkHolds({ tenantId: "fh-3", limit: 4 });
    const first = await leases.listFrameworkHolds({ tenantId: "fh-3", limit: 2 });

    expect(exact.items).toHaveLength(3);
    expect(exact).not.toHaveProperty("next");
    expect(short.items).toHaveLength(3);
    expect(short).not.toHaveProperty("next");
    expect(first.items.map((one) => one.rootExecutionId)).toEqual(["p1", "p2"]);
    expect(first.next).toBeDefined();
  });

  it("the cursor of a page is its last tree whatever the page's size, and a page of none names none", async () => {
    const { leases } = marksOn(database);
    for (const root of ["q1", "q2", "q3", "q4"])
      await leases.raiseFrameworkHold(tree("fh-6", root), { reason: HoldReason.NoCompatibleBuild });

    const first = await leases.listFrameworkHolds({ tenantId: "fh-6", limit: 3 });
    const second = await leases.listFrameworkHolds({
      tenantId: "fh-6",
      limit: 3,
      after: first.next,
    });

    expect(first.items.map((one) => one.rootExecutionId)).toEqual(["q1", "q2", "q3"]);
    expect(second.items.map((one) => one.rootExecutionId)).toEqual(["q4"]);
    expect(await leases.listFrameworkHolds({ tenantId: "fh-6", limit: 0 })).toEqual({ items: [] });
  });

  it("a page keeps the tenants apart: the cursor of one tenant's last tree skips no other tenant's", async () => {
    const { leases } = marksOn(database);
    for (const [tenantId, root] of [
      ["ta", "z"],
      ["tb", "a"],
      ["tb", "b"],
    ] as const)
      await leases.raiseFrameworkHold(tree(tenantId, root), {
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: "page-tenants",
      });

    const first = await leases.listFrameworkHolds({ limit: 1, heldByBuildId: "page-tenants" });
    const rest = await leases.listFrameworkHolds({
      limit: 5,
      heldByBuildId: "page-tenants",
      after: first.next,
    });

    expect(
      [...first.items, ...rest.items].map((one) => `${one.tenantId}/${one.rootExecutionId}`),
    ).toEqual(["ta/z", "tb/a", "tb/b"]);
  });
});

describe("the marks of a tree that is not held", () => {
  it("name no hold at all, not even an absent one", async () => {
    const { leases } = marksOn(database);
    await leases.acquire("fh-5", "plain", seconds(60));
    await leases.requestPause(tree("fh-5", "plain"), { mode: InterruptMode.AfterStep });

    expect(Object.keys(await leases.pauseOf(tree("fh-5", "plain")))).toEqual(["pause"]);
    await leases.raiseFrameworkHold(tree("fh-5", "plain"), {
      reason: HoldReason.NoCompatibleBuild,
    });
    expect(Object.keys(await leases.pauseOf(tree("fh-5", "plain")))).toContain("hold");
  });
});
