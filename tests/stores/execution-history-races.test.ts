import { ExecutionHistoryStatus } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { MySqlExecutionHistoryRepository } from "../../src/stores/mysql-execution-history.repository.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, lockWaitSeen, raw, rawRows } from "../support/history-stores.js";
import { recordOf } from "../support/history-records.js";

/**
 * The races of agbossjs/agboss#1030 and #865 on a real MySQL: a feedback entry or an anomaly mark is
 * never lost to the save that finishes the execution or to a payload compaction, in either order;
 * one mark per code; an unknown execution gets no row; a NUL in the text is kept; a compaction is
 * bounded by its limit and skips a row another transaction holds. A row lock is proved by a second
 * connection holding the row and the statement under test waiting for it (`data_lock_waits`).
 */
const database = testDatabase();
const connection = () => connectionTo(database.url());
const historyOn = () => new MySqlExecutionHistoryRepository(connection());

const START = "2026-01-05T09:00:00.000Z";
const END = "2026-01-05T09:00:05.000Z";
const LATER = new Date("2026-02-01T00:00:00.000Z");
const TENANT = "races";

const running = (id: string) =>
  recordOf(id, { tenantId: TENANT, status: ExecutionHistoryStatus.Running });
const finished = (id: string) => recordOf(id, { tenantId: TENANT });

const entry = (comment: string) => ({
  recordedAt: START,
  score: 1,
  kind: "thumbs",
  tags: [],
  comment,
});

/**
 * Holds the row of `(tenant, id)` locked in a transaction of its own while `work` runs: `work`
 * starts the statement under test and returns it; the lock is released once that statement is seen
 * waiting for it, and the statement's answer is returned.
 */
async function whileHeld<TResult>(
  tenantId: string,
  executionId: string,
  start: () => Promise<TResult>,
): Promise<TResult> {
  const holder = connection();
  return holder.pool
    .inTransaction(async (client) => {
      await client.run(
        "SELECT 1 FROM agboss_execution_history WHERE tenant_id = ? AND execution_id = ? FOR UPDATE",
        [tenantId, executionId],
      );
      const pending = start();
      await lockWaitSeen(database.url());
      return { pending };
    })
    .then(({ pending }) => pending);
}

describe("history feedback and anomaly marks across saves and compactions", () => {
  it("feedback appended while running survives the save that finishes it, and the first start stays", async () => {
    const history = historyOn();
    await history.save(running("run-then-finish"));
    expect(await history.appendFeedback(TENANT, "run-then-finish", entry("kept"))).toBe(true);

    await history.save({ ...finished("run-then-finish"), startedAt: "2026-01-05T10:00:00.000Z" });

    const found = await history.findByTenantIdAndExecutionId(TENANT, "run-then-finish");
    expect(found?.feedback).toEqual([entry("kept")]);
    expect(found?.startedAt).toBe(START);
    expect(found?.status).toBe(ExecutionHistoryStatus.Finished);
  });

  it("an unknown execution: false and no row; a NUL and any UTF-8 are kept as given", async () => {
    const history = historyOn();
    expect(await history.appendFeedback(TENANT, "nobody", entry("x"))).toBe(false);
    expect(await history.markAnomaly(TENANT, "nobody", { code: "c", markedAt: START })).toBe(false);
    expect(await history.findByTenantIdAndExecutionId(TENANT, "nobody")).toBeUndefined();

    await history.save(finished("text"));
    const odd = entry("a\u0000b \u{1F600} ");
    await history.appendFeedback(TENANT, "text", odd);
    expect((await history.findByTenantIdAndExecutionId(TENANT, "text"))?.feedback).toEqual([odd]);
  });

  it("concurrent appends of two instances both land; a mark of one code is kept once", async () => {
    const [one, two] = [historyOn(), historyOn()];
    await one.save(finished("concurrent"));
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (index % 2 === 0 ? one : two).appendFeedback(TENANT, "concurrent", entry(String(index))),
      ),
    );
    await Promise.all([
      one.markAnomaly(TENANT, "concurrent", { code: "slow", markedAt: START }),
      two.markAnomaly(TENANT, "concurrent", { code: "slow", markedAt: END }),
    ]);

    const found = await one.findByTenantIdAndExecutionId(TENANT, "concurrent");
    expect(found?.feedback).toHaveLength(10);
    expect(found?.anomalies).toEqual([{ code: "slow", markedAt: expect.any(String) as string }]);
    expect(
      await rawRows(
        database.url(),
        "SELECT feedback_count, anomaly_count FROM agboss_execution_history WHERE execution_id = 'concurrent'",
      ),
    ).toEqual([{ feedback_count: 10, anomaly_count: 1 }]);
  });

  it("concurrent saves and feedback of two instances: every entry survives, the first start stays", async () => {
    const [one, two] = [historyOn(), historyOn()];
    await one.save(running("save-race"));
    await Promise.all([
      one.save({ ...finished("save-race"), startedAt: "2026-01-05T11:00:00.000Z" }),
      ...Array.from({ length: 6 }, (_, index) =>
        two.appendFeedback(TENANT, "save-race", entry(String(index))),
      ),
    ]);

    const found = await one.findByTenantIdAndExecutionId(TENANT, "save-race");
    expect(found?.feedback).toHaveLength(6);
    expect(found?.startedAt).toBe(START);
  });

  it("two first saves of one execution at once make one row", async () => {
    const [one, two] = [historyOn(), historyOn()];

    await Promise.all([one.save(running("first-race")), two.save(running("first-race"))]);

    expect(await one.findAllByExecutionId("first-race")).toHaveLength(1);
  });

  it("compaction strips a plain ended record and leaves feedback, anomalies and running rows", async () => {
    const history = historyOn();
    await history.save(finished("plain"));
    await history.save(finished("with-feedback"));
    await history.save(finished("with-anomaly"));
    await history.save(running("running"));
    await history.appendFeedback(TENANT, "with-feedback", entry("f"));
    await history.markAnomaly(TENANT, "with-anomaly", { code: "c", markedAt: START });

    expect(await history.compactPayloadsBefore(LATER)).toBeGreaterThanOrEqual(1);

    const plain = await history.findByTenantIdAndExecutionId(TENANT, "plain");
    expect(plain?.payloadCompacted).toBe(true);
    expect(plain?.input).toBeNull();
    for (const id of ["with-feedback", "with-anomaly", "running"])
      expect((await history.findByTenantIdAndExecutionId(TENANT, id))?.payloadCompacted).toBe(
        undefined,
      );
    expect(await history.compactPayloadsBefore(LATER)).toBe(0);
  });

  it("feedback given after a compaction is added to the compacted row, never lost", async () => {
    const history = historyOn();
    await history.save(finished("after-compaction"));
    await history.compactPayloadsBefore(LATER);
    await history.appendFeedback(TENANT, "after-compaction", entry("late"));

    const found = await history.findByTenantIdAndExecutionId(TENANT, "after-compaction");
    expect(found?.payloadCompacted).toBe(true);
    expect(found?.feedback).toEqual([entry("late")]);
  });

  it("deleteRunning removes only a running header, of its tenant", async () => {
    const history = historyOn();
    await history.save(running("header"));
    await history.save(
      recordOf("header", { tenantId: "races-2", status: ExecutionHistoryStatus.Running }),
    );
    await history.save(finished("done"));

    expect(await history.deleteRunning(TENANT, "header")).toBe(true);
    expect(await history.deleteRunning(TENANT, "done")).toBe(false);

    expect(await history.findByTenantIdAndExecutionId(TENANT, "done")).toBeDefined();
    expect(await history.findByTenantIdAndExecutionId("races-2", "header")).toBeDefined();
  });
});

describe("the row locks of the history's writes", () => {
  it("appendFeedback waits for a transaction holding the row, then adds to the row as that left it", async () => {
    const history = historyOn();
    await history.save(finished("lock-feedback"));

    const appended = await whileHeld(TENANT, "lock-feedback", () =>
      history.appendFeedback(TENANT, "lock-feedback", entry("after the wait")),
    );

    expect(appended).toBe(true);
    expect((await history.findByTenantIdAndExecutionId(TENANT, "lock-feedback"))?.feedback).toEqual(
      [entry("after the wait")],
    );
  });

  it("markAnomaly waits for a transaction holding the row", async () => {
    const history = historyOn();
    await history.save(finished("lock-anomaly"));

    const marked = await whileHeld(TENANT, "lock-anomaly", () =>
      history.markAnomaly(TENANT, "lock-anomaly", { code: "c", markedAt: START }),
    );

    expect(marked).toBe(true);
    expect(
      (await history.findByTenantIdAndExecutionId(TENANT, "lock-anomaly"))?.anomalies,
    ).toHaveLength(1);
  });

  it("a save waits for a transaction holding the row", async () => {
    const history = historyOn();
    await history.save(running("lock-save"));

    await whileHeld(TENANT, "lock-save", () => history.save(finished("lock-save")));

    expect((await history.findByTenantIdAndExecutionId(TENANT, "lock-save"))?.status).toBe(
      ExecutionHistoryStatus.Finished,
    );
  });

  it("a compaction skips a row another transaction holds and strips the others", async () => {
    const history = historyOn();
    const tenantId = "skipped";
    const cutoff = new Date("2025-06-01T00:00:00.000Z");
    for (const id of ["held", "free"])
      await history.save(
        recordOf(id, {
          tenantId,
          startedAt: "2025-05-01T09:00:00.000Z",
          endedAt: "2025-05-01T09:00:05.000Z",
        }),
      );
    const holder = connection();

    const compacted = await holder.pool.inTransaction(async (client) => {
      await client.run(
        "SELECT 1 FROM agboss_execution_history WHERE tenant_id = ? AND execution_id = 'held' FOR UPDATE",
        [tenantId],
      );
      return history.compactPayloadsBefore(cutoff);
    });

    expect(compacted).toBe(1);
    expect((await history.findByTenantIdAndExecutionId(tenantId, "free"))?.payloadCompacted).toBe(
      true,
    );
    expect(
      (await history.findByTenantIdAndExecutionId(tenantId, "held"))?.payloadCompacted,
    ).toBeUndefined();
  });
});

describe("one tenant's writes never touch another's row of the same ids", () => {
  it("feedback, an anomaly mark, a save and a compaction stay in their tenant", async () => {
    const history = historyOn();
    const old = { startedAt: "2025-01-01T09:00:00.000Z", endedAt: "2025-01-01T09:00:05.000Z" };
    for (const tenantId of ["tn-1", "tn-2"])
      await history.save(recordOf("shared", { tenantId, ...old }));

    await history.appendFeedback("tn-1", "shared", entry("one"));
    await history.markAnomaly("tn-1", "shared", { code: "c", markedAt: START });
    await history.save(recordOf("shared", { tenantId: "tn-1", threadId: "moved", ...old }));

    const other = await history.findByTenantIdAndExecutionId("tn-2", "shared");
    expect(other?.feedback).toEqual([]);
    expect(other?.anomalies).toEqual([]);
    expect(other?.threadId).toBe("thread-1");
    expect(await history.compactPayloadsBefore(new Date("2025-02-01T00:00:00.000Z"))).toBe(1);
    expect(
      (await history.findByTenantIdAndExecutionId("tn-1", "shared"))?.payloadCompacted,
    ).toBeUndefined();
    expect(other?.payloadCompacted).toBeUndefined();
    expect((await history.findByTenantIdAndExecutionId("tn-2", "shared"))?.payloadCompacted).toBe(
      true,
    );
  });
});

const BATCH = 200;

describe("compactPayloadsBefore over more than a batch", () => {
  const seed = async (tenant: string, count: number) => {
    const history = historyOn();
    await history.save(
      recordOf("seed", {
        tenantId: tenant,
        startedAt: "2024-03-01T09:00:00.000Z",
        endedAt: "2024-03-01T09:00:05.000Z",
      }),
    );
    await raw(
      database.url(),
      `INSERT INTO agboss_execution_history
         (tenant_id, execution_id, thread_id, started_at, ended_at, workflow, route, status, record, actor_ids)
       WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count)})
       SELECT tenant_id, CONCAT('bulk-', i), thread_id, started_at, ended_at, workflow, route, status,
         REPLACE(record, '"executionId":"seed"', CONCAT('"executionId":"bulk-', i, '"')), actor_ids
       FROM agboss_execution_history, n WHERE tenant_id = '${tenant}' AND execution_id = 'seed'`,
    );
    return history;
  };
  const compactedIn = async (tenant: string): Promise<number> =>
    Number(
      (
        await rawRows(
          database.url(),
          `SELECT COUNT(*) AS n FROM agboss_execution_history WHERE tenant_id = '${tenant}' AND payload_compacted = 1`,
        )
      )[0]?.n,
    );
  const cutoff = new Date("2024-04-01T00:00:00.000Z");

  it("a limit of more than a batch strips exactly that many: a batch, then what the limit leaves", async () => {
    const history = await seed("bulk-limit", BATCH * 2 + 50);

    expect(await history.compactPayloadsBefore(cutoff, BATCH + 50)).toBe(BATCH + 50);
    expect(await compactedIn("bulk-limit")).toBe(BATCH + 50);
    expect(await history.compactPayloadsBefore(cutoff, BATCH * 3)).toBe(BATCH + 1);
    expect(await compactedIn("bulk-limit")).toBe(BATCH * 2 + 51);
  });

  it("no limit strips every row, batch after batch, however many", async () => {
    const history = await seed("bulk-all", BATCH * 2 + 50);

    expect(await history.compactPayloadsBefore(cutoff)).toBe(BATCH * 2 + 51);
    expect(await compactedIn("bulk-all")).toBe(BATCH * 2 + 51);
    expect(await history.compactPayloadsBefore(cutoff)).toBe(0);
  });

  it("exactly a batch of rows is stripped and the look after it finds none", async () => {
    const history = await seed("bulk-exact", BATCH - 1);

    expect(await history.compactPayloadsBefore(cutoff)).toBe(BATCH);
    expect(await history.compactPayloadsBefore(cutoff)).toBe(0);
  });
});

describe("what a save writes", () => {
  it("the compacted flag of the record, the route of its path and the start in milliseconds", async () => {
    const history = historyOn();
    await history.save(recordOf("flagged", { tenantId: "cols", payloadCompacted: true }));
    await history.save(recordOf("plain", { tenantId: "cols" }));

    expect(
      await rawRows(
        database.url(),
        "SELECT execution_id, payload_compacted, started_at, workflow, status FROM agboss_execution_history WHERE tenant_id = 'cols' ORDER BY execution_id",
      ),
    ).toEqual([
      {
        execution_id: "flagged",
        payload_compacted: 1,
        started_at: Date.parse(START),
        workflow: "desk-workflow",
        status: "finished",
      },
      {
        execution_id: "plain",
        payload_compacted: 0,
        started_at: Date.parse(START),
        workflow: "desk-workflow",
        status: "finished",
      },
    ]);
  });
});
