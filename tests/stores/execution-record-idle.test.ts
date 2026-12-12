import { describe, expect, it } from "vitest";
import { deleteIdleThreads, newIdleCursors } from "../../src/stores/records/record-idle.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, raw, rawRows } from "../support/record-stores.js";

/**
 * The idle sweep over more threads than a look removes (agbossjs/agboss#1303c): a look removes a hundred of a workflow and
 * remembers where it stopped, the next one goes on from there (the keyset `(last_active_at, tenant_id, id)`), the last
 * one reads the rest and forgets the cursor.
 */
const database = testDatabase();
const CUTOFF = new Date("2026-01-01T00:00:00.000Z");
const ended = () => Promise.resolve(true);
const threadsOf = async (workflow: string): Promise<number> =>
  Number(
    (
      await rawRows(
        database.url(),
        `SELECT count(*) AS n FROM agboss_threads WHERE workflow = '${workflow}'`,
      )
    )[0]?.n,
  );

/** `count` idle threads `<prefix>-0001…` of `workflow`, all active at `at` (ms). */
const seed = (workflow: string, prefix: string, count: number, at = 1_748_736_000_000) =>
  raw(
    database.url(),
    `INSERT INTO agboss_threads (tenant_id, id, workflow, created_at, last_active_at)
     WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count)})
     SELECT 'idle', CONCAT('${prefix}-', LPAD(i, 4, '0')), '${workflow}', 0, ${String(at)} FROM n`,
  );

describe("deleteIdleThreads over many threads", () => {
  it("a hundred a look, the cursor kept between looks and dropped by the last one", async () => {
    await seed("idle-wf", "t", 250);
    const pool = connectionTo(database.url()).pool;
    const cursors = newIdleCursors();
    const cutoffs = new Map([["idle-wf", CUTOFF]]);

    expect(await deleteIdleThreads(pool, cutoffs, ended, cursors)).toBe(100);
    expect(await threadsOf("idle-wf")).toBe(150);
    expect(cursors.has("idle-wf")).toBe(true);

    expect(await deleteIdleThreads(pool, cutoffs, ended, cursors)).toBe(100);
    expect(cursors.has("idle-wf")).toBe(true);

    expect(await deleteIdleThreads(pool, cutoffs, ended, cursors)).toBe(50);
    expect(cursors.has("idle-wf")).toBe(false);
    expect(await threadsOf("idle-wf")).toBe(0);
  });

  it("a look removes at most a hundred threads of a workflow however many are idle and the rest stay for the next", async () => {
    await seed("keep-wf", "k", 150);
    const pool = connectionTo(database.url()).pool;

    const removed = await deleteIdleThreads(
      pool,
      new Map([["keep-wf", CUTOFF]]),
      ended,
      newIdleCursors(),
    );

    expect(removed).toBe(100);
    expect(await threadsOf("keep-wf")).toBe(50);
  });

  it("threads kept by a look never starve the ones behind them: the cursor moves past, ties on the instant break by tenant and id", async () => {
    // 120 threads of one instant, the first 100 by key kept (a live run), 20 idle behind them
    await seed("starve-wf", "s", 120);
    await raw(
      database.url(),
      `INSERT INTO agboss_execution_records (id, run_id, tenant_id, thread_id, workflow, created_at, task, reply_with,
         status, stop_reason, route, steps, cost_usd, prompt_version, model_version)
       SELECT CONCAT('rec-', id), CONCAT('run-', id), tenant_id, id, workflow, 0, 't', 'r', 'paused', '', '[]', '[]', 0, 'p', 'm'
       FROM agboss_threads WHERE workflow = 'starve-wf' AND id <= 's-0100'`,
    );
    const pool = connectionTo(database.url()).pool;
    const cursors = newIdleCursors();

    const first = await deleteIdleThreads(pool, new Map([["starve-wf", CUTOFF]]), ended, cursors);

    expect(first).toBe(20);
    expect(await threadsOf("starve-wf")).toBe(100);
  });

  it("pages by (last_active_at, tenant_id, id): over ties of the instant and two tenants every thread is read once, none twice", async () => {
    const at = 1_748_736_000_000;
    for (const tenant of ["ta", "tb"])
      for (const [instant, prefix] of [
        [at, "p"],
        [at + 1, "q"],
      ] as const)
        await raw(
          database.url(),
          `INSERT INTO agboss_threads (tenant_id, id, workflow, created_at, last_active_at)
           WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 125)
           SELECT '${tenant}', CONCAT('${prefix}-', LPAD(i, 4, '0')), 'tie-wf', 0, ${String(instant)} FROM n`,
        );
    await raw(
      database.url(),
      `INSERT INTO agboss_execution_records (id, run_id, tenant_id, thread_id, workflow, created_at, task, reply_with,
         status, stop_reason, route, steps, cost_usd, prompt_version, model_version)
       SELECT CONCAT(tenant_id, '/rec-', id), CONCAT(tenant_id, '/run-', id), tenant_id, id, workflow, 0, 't', 'r', 'paused', '', '[]', '[]', 0, 'p', 'm'
       FROM agboss_threads WHERE workflow = 'tie-wf'`,
    );
    const asked: string[] = [];
    const live = (tree: { tenantId: string; rootExecutionId: string }) => {
      asked.push(tree.rootExecutionId);
      return Promise.resolve(false);
    };

    const removed = await deleteIdleThreads(
      connectionTo(database.url()).pool,
      new Map([["tie-wf", CUTOFF]]),
      live,
      newIdleCursors(),
    );

    expect(removed).toBe(0);
    expect(asked).toHaveLength(500);
    expect(new Set(asked).size).toBe(500);
  });
});
