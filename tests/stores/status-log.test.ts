import { StatusTrigger, ThreadStatus, type ThreadStatusTransition } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { recordTransitionOf, transitionOf, transitionOfRow } from "../../src/stores/status-log.js";

/**
 * The rules that say which write is a change of a thread's status (agbossjs/agboss#1341d), pure: the
 * row a change writes, what a stored row reads as, and the transition a record's status write makes.
 */
const THREAD = { tenantId: "acme", threadId: "thread-1" } as const;
const AT = new Date("2026-01-05T09:00:00.000Z");

const row = (toStatus: ThreadStatus, seq = 1): ThreadStatusTransition => ({
  ...THREAD,
  seq,
  fromStatus: null,
  toStatus,
  trigger: StatusTrigger.Start,
  at: AT,
});

const next = (toStatus: ThreadStatus, trigger = StatusTrigger.Start) => ({
  ...THREAD,
  toStatus,
  trigger,
});

describe("transitionOfRow", () => {
  const stored = (fields: object) => ({
    tenant_id: "acme",
    thread_id: "thread-1",
    seq: 2,
    from_status: null,
    to_status: "running",
    status_trigger: "start",
    reason: null,
    actor: null,
    lease_token: null,
    at: AT.getTime(),
    ...fields,
  });

  it("reads every column, the lease token, the reason and the actor only when a row has them", () => {
    const full = transitionOfRow(
      stored({ lease_token: 7, reason: "why", actor: "ann", from_status: "paused" }),
    );
    const bare = transitionOfRow(stored({}));

    expect(full).toEqual({
      ...THREAD,
      seq: 2,
      fromStatus: ThreadStatus.Paused,
      toStatus: ThreadStatus.Running,
      trigger: StatusTrigger.Start,
      leaseToken: 7,
      reason: "why",
      actor: "ann",
      at: AT,
    });
    expect(bare).toStrictEqual({
      ...THREAD,
      seq: 2,
      fromStatus: null,
      toStatus: ThreadStatus.Running,
      trigger: StatusTrigger.Start,
      at: AT,
    });
  });
});

describe("transitionOf", () => {
  it("the first change has seq 1 and no from-status", () => {
    const written = transitionOf(next(ThreadStatus.Running), undefined, AT);

    expect(written).toStrictEqual({
      ...THREAD,
      seq: 1,
      fromStatus: null,
      toStatus: ThreadStatus.Running,
      trigger: StatusTrigger.Start,
      at: AT,
    });
  });

  it("a change from the last status is one more than its seq, with the command's details", () => {
    const written = transitionOf(
      {
        ...next(ThreadStatus.Stopping, StatusTrigger.Stop),
        reason: "maintenance",
        actor: "alice",
        leaseToken: 4,
      },
      row(ThreadStatus.Running, 3),
      AT,
    );

    expect(written).toStrictEqual({
      ...THREAD,
      seq: 4,
      fromStatus: ThreadStatus.Running,
      toStatus: ThreadStatus.Stopping,
      trigger: StatusTrigger.Stop,
      reason: "maintenance",
      actor: "alice",
      leaseToken: 4,
      at: AT,
    });
  });

  it("a repeat of the thread's status changes nothing", () => {
    expect(transitionOf(next(ThreadStatus.Paused), row(ThreadStatus.Paused), AT)).toBeUndefined();
  });

  it.each([ThreadStatus.Stopping, ThreadStatus.Cancelling])(
    "a record moving through running while the thread is %s does not make it run again",
    (under) => {
      expect(transitionOf(next(ThreadStatus.Running), row(under), AT)).toBeUndefined();
    },
  );

  it("running after any other status, or another status after a stop under way, is a change", () => {
    const resumed = transitionOf(next(ThreadStatus.Running), row(ThreadStatus.Paused, 3), AT);
    const finished = transitionOf(next(ThreadStatus.Finished), row(ThreadStatus.Stopping, 3), AT);
    const first = transitionOf(next(ThreadStatus.Running), undefined, AT);

    expect(resumed).toMatchObject({
      seq: 4,
      fromStatus: ThreadStatus.Paused,
      toStatus: ThreadStatus.Running,
    });
    expect(finished).toMatchObject({ seq: 4, fromStatus: ThreadStatus.Stopping });
    expect(first).toMatchObject({ seq: 1, fromStatus: null, at: AT });
  });
});

describe("recordTransitionOf", () => {
  it.each([
    ["running", ThreadStatus.Running, StatusTrigger.Start],
    ["paused", ThreadStatus.Paused, StatusTrigger.Ask],
    ["answered", ThreadStatus.Finished, StatusTrigger.Finish],
    ["guarded", ThreadStatus.Finished, StatusTrigger.Finish],
    ["failed", ThreadStatus.Failed, StatusTrigger.Fail],
    ["stopped", ThreadStatus.Stopped, StatusTrigger.Stop],
    ["cancelled", ThreadStatus.Cancelled, StatusTrigger.Cancel],
  ])("a %s record makes the thread %s, by %s", (recordStatus, toStatus, trigger) => {
    expect(recordTransitionOf(THREAD, recordStatus, undefined, undefined)).toStrictEqual({
      ...THREAD,
      toStatus,
      trigger,
    });
  });

  it.each(["queued", "written", "unknown"])("a %s record is no thread status", (recordStatus) => {
    expect(recordTransitionOf(THREAD, recordStatus, undefined, undefined)).toBeUndefined();
  });

  it("a record running again after a business pause is a resume, also after both pauses; after anything else a start", () => {
    for (const was of [ThreadStatus.Paused, ThreadStatus.DualPaused])
      expect(recordTransitionOf(THREAD, "running", row(was), undefined)).toMatchObject({
        trigger: StatusTrigger.Resume,
      });
    expect(
      recordTransitionOf(THREAD, "running", row(ThreadStatus.Finished), undefined),
    ).toMatchObject({
      trigger: StatusTrigger.Start,
    });
    expect(
      recordTransitionOf(THREAD, "answered", row(ThreadStatus.Paused), undefined),
    ).toMatchObject({
      trigger: StatusTrigger.Finish,
    });
  });

  it("a command's context names the status, the trigger and the details of its write", () => {
    const written = recordTransitionOf(THREAD, "paused", undefined, {
      toStatus: ThreadStatus.ExternallyPaused,
      trigger: StatusTrigger.Pause,
      reason: "freeze",
      actor: "ops",
      leaseToken: 2,
    });

    expect(written).toStrictEqual({
      ...THREAD,
      toStatus: ThreadStatus.ExternallyPaused,
      trigger: StatusTrigger.Pause,
      reason: "freeze",
      actor: "ops",
      leaseToken: 2,
    });
  });

  it("a context with the trigger alone keeps the record's status, and one with the status alone its trigger", () => {
    expect(
      recordTransitionOf(THREAD, "paused", undefined, { trigger: StatusTrigger.Pause }),
    ).toMatchObject({ toStatus: ThreadStatus.Paused, trigger: StatusTrigger.Pause });
    expect(
      recordTransitionOf(THREAD, "paused", undefined, { toStatus: ThreadStatus.Held }),
    ).toMatchObject({ toStatus: ThreadStatus.Held, trigger: StatusTrigger.Ask });
  });
});
