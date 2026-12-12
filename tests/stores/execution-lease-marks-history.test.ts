import { InterruptMode, StatusTrigger, ThreadStatus, type NewStatusTransition } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { marksOn } from "../support/mark-stores.js";

/**
 * Which mark writes a history row (agbossjs/agboss#1341d): a row only when the call set or escalated
 * its mark, in the mark's own transaction. Each call here carries a transition of its own (a status
 * the thread did not have), so a row a call must not write cannot hide as a repeat of the last one.
 */
const database = testDatabase();

const tree = (root: string) => ({ tenantId: "default", rootExecutionId: root });
const to = (
  thread: string,
  toStatus: ThreadStatus,
  trigger: StatusTrigger,
): NewStatusTransition => ({
  tenantId: "default",
  threadId: thread,
  toStatus,
  trigger,
});

describe("the stop mark's history rows", () => {
  it("a stop escalated from after-step to immediate writes its row; a repeat, and a lower mode after immediate, none", async () => {
    const { leases, records } = marksOn(database);
    const thread = "h-stop";

    await leases.requestStop(
      tree("h-stop"),
      InterruptMode.AfterStep,
      to(thread, ThreadStatus.Stopping, StatusTrigger.Stop),
    );
    await leases.requestStop(
      tree("h-stop"),
      InterruptMode.AfterStep,
      to(thread, ThreadStatus.Held, StatusTrigger.Hold),
    );
    await leases.requestStop(
      tree("h-stop"),
      InterruptMode.Immediate,
      to(thread, ThreadStatus.Cancelling, StatusTrigger.Cancel),
    );
    await leases.requestStop(
      tree("h-stop"),
      InterruptMode.Immediate,
      to(thread, ThreadStatus.Paused, StatusTrigger.Ask),
    );
    await leases.requestStop(
      tree("h-stop"),
      InterruptMode.AfterStep,
      to(thread, ThreadStatus.Failed, StatusTrigger.Fail),
    );

    expect((await records.statusHistory("default", thread)).map((row) => row.toStatus)).toEqual([
      ThreadStatus.Stopping,
      ThreadStatus.Cancelling,
    ]);
  });

  it("a first stop at immediate writes its row, and an immediate stop after it none", async () => {
    const { leases, records } = marksOn(database);
    const thread = "h-stop-imm";

    await leases.requestStop(
      tree("h-stop-imm"),
      InterruptMode.Immediate,
      to(thread, ThreadStatus.Stopping, StatusTrigger.Stop),
    );
    await leases.requestStop(
      tree("h-stop-imm"),
      InterruptMode.Immediate,
      to(thread, ThreadStatus.Held, StatusTrigger.Hold),
    );

    expect((await records.statusHistory("default", thread)).map((row) => row.toStatus)).toEqual([
      ThreadStatus.Stopping,
    ]);
  });
});

describe("the pause and the cancel's history rows", () => {
  it("a pause writes its row once: a pause of a paused tree, whatever its transition, none; the next pause after the lift one", async () => {
    const { leases, records } = marksOn(database);
    const thread = "h-pause";
    const pause = { mode: InterruptMode.AfterStep };

    await leases.requestPause(
      tree("h-pause"),
      pause,
      to(thread, ThreadStatus.ExternallyPaused, StatusTrigger.Pause),
    );
    await leases.requestPause(
      tree("h-pause"),
      pause,
      to(thread, ThreadStatus.Held, StatusTrigger.Hold),
    );
    await leases.unpause(tree("h-pause"), to(thread, ThreadStatus.Running, StatusTrigger.Unpause));
    await leases.requestPause(
      tree("h-pause"),
      pause,
      to(thread, ThreadStatus.Stopping, StatusTrigger.Stop),
    );

    expect((await records.statusHistory("default", thread)).map((row) => row.toStatus)).toEqual([
      ThreadStatus.ExternallyPaused,
      ThreadStatus.Running,
      ThreadStatus.Stopping,
    ]);
  });

  it("a cancel writes its row once: a cancel of a cancelled tree, whatever its transition, none", async () => {
    const { leases, records } = marksOn(database);
    const thread = "h-cancel";

    await leases.requestCancel(
      tree("h-cancel"),
      to(thread, ThreadStatus.Cancelling, StatusTrigger.Cancel),
    );
    await leases.requestCancel(tree("h-cancel"), to(thread, ThreadStatus.Held, StatusTrigger.Hold));

    expect((await records.statusHistory("default", thread)).map((row) => row.toStatus)).toEqual([
      ThreadStatus.Cancelling,
    ]);
  });

  it("a cancel with no transition writes no row, and the mark is set", async () => {
    const { leases, records } = marksOn(database);

    await leases.requestCancel(tree("h-cancel-none"));

    expect(await records.statusHistory("default", "h-cancel-none")).toEqual([]);
    expect(await leases.isCancelRequested(tree("h-cancel-none"))).toBe(true);
  });
});
