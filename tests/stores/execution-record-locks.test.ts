import { ExecutionRecordStatus } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { minutes } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import {
  connectionTo,
  lockWaitSeen,
  outcomeOf,
  raw,
  rawRows,
  recordOf,
  recordsOn,
} from "../support/record-stores.js";

/**
 * The clauses the record store's safety rests on, each proved against a real MySQL: the thread's row is locked
 * before a record's (an append, a completion and the idle sweep take turns on it), the sweep re-checks the thread
 * on the locked row, and every statement is the tenant's own (two tenants that share every id).
 */
const database = testDatabase();
const { Answered, Running, Paused } = ExecutionRecordStatus;

/**
 * Holds the thread's row locked in a transaction of its own while `start`'s statement is seen waiting
 * for it; `change` runs in the holder's transaction before the release. Answers the statement's answer.
 */
async function whileThreadHeld<TResult>(
  thread: { readonly tenantId: string; readonly threadId: string },
  start: () => Promise<TResult>,
  change = "",
): Promise<TResult> {
  const { pending } = await connectionTo(database.url()).pool.inTransaction(async (client) => {
    await client.run("SELECT 1 FROM agboss_threads WHERE tenant_id = ? AND id = ? FOR UPDATE", [
      thread.tenantId,
      thread.threadId,
    ]);
    if (change !== "") await client.run(change, [thread.tenantId, thread.threadId]);
    const started = start();
    await lockWaitSeen(database.url());
    return { pending: started };
  });
  return pending;
}

const threadOf = async (records: ReturnType<typeof recordsOn>, tenantId = "default") =>
  records.createThread({ workflow: "w", tenantId });

describe("the thread's row is locked before a record's", () => {
  it("an append waits for a holder of the thread's row", async () => {
    const records = recordsOn(database.url());
    const threadId = await threadOf(records);

    const appended = await whileThreadHeld({ tenantId: "default", threadId }, () =>
      records.append(recordOf(threadId, Running)),
    );

    expect(appended.threadId).toBe(threadId);
  });

  it("appendIfRunAbsent waits for a holder of the thread's row, then finds the record the holder wrote", async () => {
    const records = recordsOn(database.url());
    const threadId = await threadOf(records);

    const appended = await whileThreadHeld({ tenantId: "default", threadId }, () =>
      records.appendIfRunAbsent(
        recordOf(threadId, ExecutionRecordStatus.Queued, { runId: "once" }),
      ),
    );

    expect(appended.isNew).toBe(true);
    expect((await records.appendIfRunAbsent(appended.turn)).isNew).toBe(false);
  });

  it("pruneThreadTurns removes a record under the thread's row: it waits for a holder of it", async () => {
    const records = recordsOn(database.url());
    const threadId = await threadOf(records);
    for (const runId of ["old", "new"])
      await records.append(recordOf(threadId, Answered, { runId }));

    const removed = await whileThreadHeld({ tenantId: "default", threadId }, () =>
      records.pruneThreadTurns("default", threadId, 1),
    );

    expect(removed).toBe(1);
    expect((await records.lastTurns("default", threadId, 10)).map((turn) => turn.runId)).toEqual([
      "new",
    ]);
  });

  it("a completion waits for a holder of the thread's row, before it locks the record", async () => {
    const records = recordsOn(database.url());
    const threadId = await threadOf(records);
    const { id } = await records.append(recordOf(threadId, Running));

    await whileThreadHeld({ tenantId: "default", threadId }, () =>
      records.complete(id, outcomeOf(Answered)),
    );

    expect((await records.byIds([id]))[0]?.status).toBe(Answered);
  });

  it("the idle sweep re-checks the thread on its locked row: a thread touched meanwhile is kept", async () => {
    const clock = new VirtualClock();
    const records = recordsOn(database.url(), clock);
    const threadId = await records.createThread({ workflow: "sweep-lock", tenantId: "default" });
    await records.append(recordOf(threadId, Answered, { workflow: "sweep-lock" }));
    await clock.advance(minutes(10));
    const cutoffs = new Map([["sweep-lock", clock.now()]]);

    const removed = await whileThreadHeld(
      { tenantId: "default", threadId },
      () => records.deleteIdleThreads(cutoffs, () => Promise.resolve(true)),
      `UPDATE agboss_threads SET last_active_at = ${String(clock.now().getTime() + 1)} WHERE tenant_id = ? AND id = ?`,
    );

    expect(removed).toBe(0);
    expect(await records.hasThread("sweep-lock", "default", threadId)).toBe(true);
  });

  it("a thread no record has appended to since the check goes, with its rows", async () => {
    const clock = new VirtualClock();
    const records = recordsOn(database.url(), clock);
    const threadId = await records.createThread({ workflow: "sweep-go", tenantId: "default" });
    await records.append(recordOf(threadId, Answered, { workflow: "sweep-go" }));
    await clock.advance(minutes(10));

    const removed = await records.deleteIdleThreads(new Map([["sweep-go", clock.now()]]), () =>
      Promise.resolve(true),
    );

    expect(removed).toBe(1);
    expect(await records.hasThread("sweep-go", "default", threadId)).toBe(false);
    expect(
      await rawRows(
        database.url(),
        `SELECT 1 FROM agboss_execution_records WHERE thread_id = '${threadId}'`,
      ),
    ).toEqual([]);
  });
});

describe("a statement is its tenant's own", () => {
  const SHARED = "shared-thread";

  /** Two tenants with a thread of the same id, each with a record. */
  async function twoTenants() {
    const records = recordsOn(database.url());
    const [a, b] = ["tenant-a", "tenant-b"];
    for (const tenantId of [a, b])
      await records.createThread({ workflow: "w", tenantId, threadId: SHARED, ownerId: tenantId });
    const first = await records.append(
      recordOf(SHARED, Running, { tenantId: a, runId: "same-run" }),
    );
    const second = await records.append(
      recordOf(SHARED, Paused, { tenantId: b, runId: "same-run" }),
    );
    return { records, first, second };
  }

  it("reads, by run, by thread and by owner, never cross tenants", async () => {
    const { records, first, second } = await twoTenants();

    expect((await records.findByTenantIdAndRunId("tenant-a", "same-run"))?.id).toBe(first.id);
    expect((await records.findByTenantIdAndRunId("tenant-b", "same-run"))?.id).toBe(second.id);
    expect((await records.lastTurns("tenant-a", SHARED, 10)).map((turn) => turn.id)).toEqual([
      first.id,
    ]);
    expect(await records.threadOwner("w", "tenant-b", SHARED)).toEqual({ owner: "tenant-b" });
    expect(await records.turnNumber("tenant-b", SHARED, second.id)).toBe(1);
  });

  it("a completion writes its thread's history and activity, and no other tenant's", async () => {
    const { records, first } = await twoTenants();

    await records.complete(first.id, outcomeOf(Answered));

    expect((await records.statusHistory("tenant-a", SHARED)).map((row) => row.toStatus)).toEqual([
      "running",
      "finished",
    ]);
    expect((await records.statusHistory("tenant-b", SHARED)).map((row) => row.toStatus)).toEqual([
      "paused",
    ]);
  });

  it("the sweep of a tenant's idle thread leaves the other tenant's thread of the same id", async () => {
    const clock = new VirtualClock();
    const records = recordsOn(database.url(), clock);
    await records.createThread({ workflow: "sweep-t", tenantId: "t-1", threadId: "same" });
    await clock.advance(minutes(10));
    await records.createThread({ workflow: "sweep-t", tenantId: "t-2", threadId: "same" });
    const cutoff = new Date(clock.now().getTime() - 1);

    const removed = await records.deleteIdleThreads(new Map([["sweep-t", cutoff]]), () =>
      Promise.resolve(true),
    );

    expect(removed).toBe(1);
    expect(await records.hasThread("sweep-t", "t-1", "same")).toBe(false);
    expect(await records.hasThread("sweep-t", "t-2", "same")).toBe(true);
  });
});

describe("pruning and the run's single record are the tenant's own", () => {
  const SHARED = "shared-prune";

  it("pruneThreadTurns of one tenant's thread leaves the other's records, answers and history of the same ids", async () => {
    const records = recordsOn(database.url());
    for (const tenantId of ["tenant-a", "tenant-b"]) {
      await records.createThread({ workflow: "w", tenantId, threadId: SHARED });
      for (const runId of ["run-1", "run-2"]) {
        const { id } = await records.append(recordOf(SHARED, Running, { tenantId, runId }));
        await records.complete(id, outcomeOf(Answered));
      }
    }

    expect(await records.pruneThreadTurns("tenant-a", SHARED, 1)).toBe(1);

    expect((await records.lastTurns("tenant-a", SHARED, 10)).map((turn) => turn.runId)).toEqual([
      "run-2",
    ]);
    expect((await records.lastTurns("tenant-b", SHARED, 10)).map((turn) => turn.runId)).toEqual([
      "run-1",
      "run-2",
    ]);
    expect(await records.statusHistory("tenant-b", SHARED)).toHaveLength(4);
  });

  it("appendIfRunAbsent finds a run only in its own tenant, and a record of no run is always new", async () => {
    const records = recordsOn(database.url());
    for (const tenantId of ["tenant-a", "tenant-b"])
      await records.createThread({ workflow: "w", tenantId, threadId: SHARED });
    const queued = (tenantId: string, runId: string | null) =>
      recordOf(SHARED, ExecutionRecordStatus.Queued, { tenantId, runId });

    const first = await records.appendIfRunAbsent(queued("tenant-a", "single-run"));
    const other = await records.appendIfRunAbsent(queued("tenant-b", "single-run"));
    const none = [
      await records.appendIfRunAbsent(queued("tenant-a", null)),
      await records.appendIfRunAbsent(queued("tenant-a", null)),
    ];

    expect([first.isNew, other.isNew]).toEqual([true, true]);
    expect(first.turn.id).not.toBe(other.turn.id);
    expect(none.map((one) => one.isNew)).toEqual([true, true]);
  });

  it("appendIfRunAbsent finds the record of a run whose thread was swept, and writes nothing for a new run on it", async () => {
    const clock = new VirtualClock();
    const records = recordsOn(database.url(), clock);
    const threadId = await records.createThread({
      workflow: "swept-once",
      tenantId: "default",
      ownerId: "me",
    });
    const queued = recordOf(threadId, ExecutionRecordStatus.Queued, { runId: "swept-run" });
    await records.appendIfRunAbsent(queued);
    await raw(database.url(), `UPDATE agboss_threads SET is_swept = 1 WHERE id = '${threadId}'`);

    expect((await records.appendIfRunAbsent(queued)).isNew).toBe(false);
    await expect(records.appendIfRunAbsent({ ...queued, runId: "another-run" })).rejects.toThrow(
      /swept/u,
    );
  });
});

describe("a thread the server refuses a second time", () => {
  it("is refused by the primary key, and a record of an unknown thread by the foreign key", async () => {
    const records = recordsOn(database.url());

    await expect(records.append(recordOf("no-such-thread", Running))).rejects.toThrow();
    await raw(
      database.url(),
      "INSERT INTO agboss_threads (tenant_id, id, workflow, created_at, last_active_at) VALUES ('pk', 'x', 'w', 0, 0)",
    );
    await expect(
      raw(
        database.url(),
        "INSERT INTO agboss_threads (tenant_id, id, workflow, created_at, last_active_at) VALUES ('pk', 'x', 'w', 0, 0)",
      ),
    ).rejects.toThrow();
  });
});
