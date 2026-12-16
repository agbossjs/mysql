import { describe, expect, it } from "vitest";
import { deleteIdleThreads, newIdleCursors } from "../../src/stores/records/record-idle.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { finish, openTransaction } from "./pause-locks.js";
import { impatient } from "./impatient-pool.js";

/**
 * The idle sweep's removal of a thread (agbossjs/agboss#1303c) locks only the thread's own rows: a
 * thread of 200 runs swept beside a live one whose record, summary, status row and pause answer —
 * each next to one of the swept thread's in key order — another session holds, never waited for. On
 * MySQL 8.4 a `DELETE` by a prefix of a key (`tenant_id = ? AND thread_id = ?`) or by a list of runs
 * is answered by a scan of the table, or a range that locks the row past it.
 */
const database = testDatabase();
const CUTOFF = new Date("2026-01-01T00:00:00.000Z");
/** The swept thread's runs: a thread's runs have no bound, 200 is past where the plans turn to a scan. */
const RUNS = 200;
const LIVE = 30;
const TABLES = [
  "agboss_execution_records",
  "agboss_execution_summaries",
  "agboss_thread_status_transitions",
  "agboss_pause_answers",
];

/** `count` rows of `thread` in each of the thread's tables, ids `<i>` then `suffix`, runs `run-<i><suffix>`. */
async function threadRows(thread: string, count: number, suffix: string): Promise<void> {
  const n = `WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count - 1)})`;
  const id = (prefix: string) => `CONCAT('${prefix}', LPAD(i, 4, '0'), '${suffix}')`;
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_execution_records (id, run_id, tenant_id, thread_id, workflow, created_at, task, reply_with,
       status, stop_reason, route, steps, cost_usd, prompt_version, model_version)
     ${n} SELECT ${id("rec-")}, ${id("run-")}, 't', '${thread}', 'idle-wf', 0, 't', 'r', 'completed', '', '[]', '[]', 0, 'p', 'm' FROM n`,
  );
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_execution_summaries (id, tenant_id, thread_id, workflow, memory, from_record_id, to_record_id,
       from_seq, to_seq, turns, text, cost_usd, created_at)
     ${n} SELECT ${id("sum-")}, 't', '${thread}', 'idle-wf', 'm', 'a', 'b', 0, i, 1, 'x', 0, 0 FROM n`,
  );
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, to_status, status_trigger, at, actor_ids)
     ${n} SELECT 't', '${thread}', i, 'idle', 'turn', 0, '[]' FROM n`,
  );
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
     ${n} SELECT 't', ${id("run-")}, 'step', '0', '{}', '[]' FROM n`,
  );
  await rowsOn(
    database.url(),
    "INSERT INTO agboss_thread_locks (tenant_id, thread_id) VALUES ('t', ?)",
    [thread],
  );
}

/**
 * The tables' statistics as a removal of the idle thread that rolled back leaves them (a sweep that failed): InnoDB
 * counts the deleted rows off its estimate of the table's size and does not count them back on the rollback, so a
 * thread's rows outnumber the table's estimate and a `DELETE` of them is planned as a scan of the table. Taken
 * once (`ANALYZE`), never recalculated by the server behind the test (`STATS_AUTO_RECALC = 0`).
 */
async function statisticsAfterRolledBackRemoval(): Promise<void> {
  const session = await openTransaction(database.url());
  for (const table of TABLES) {
    await session.connection.query(`ALTER TABLE ${table} STATS_AUTO_RECALC = 0`);
    await session.connection.query(`ANALYZE TABLE ${table}`);
  }
  await session.connection.query("START TRANSACTION");
  await session.connection.query(
    "DELETE FROM agboss_pause_answers WHERE tenant_id = 't' AND root_execution_id NOT LIKE '%-live'",
  );
  for (const table of TABLES.slice(0, 3))
    await session.connection.query(
      `DELETE FROM ${table} WHERE tenant_id = 't' AND thread_id = 'idle'`,
    );
  await finish(session, "ROLLBACK");
}

const countOf = async (table: string, thread: string): Promise<number> =>
  Number(
    (
      await rowsOn(database.url(), `SELECT COUNT(*) AS n FROM ${table} WHERE thread_id = ?`, [
        thread,
      ])
    )[0]?.n,
  );

describe("the idle sweep beside a live thread", () => {
  it("removes a thread of 200 runs without waiting for the rows of another thread another session holds", async () => {
    await rowsOn(
      database.url(),
      `INSERT INTO agboss_threads (tenant_id, id, workflow, created_at, last_active_at)
       VALUES ('t', 'idle', 'idle-wf', 0, 0), ('t', 'live', 'live-wf', 0, 0)`,
    );
    await threadRows("live", LIVE, "-live");
    await threadRows("idle", RUNS, "");
    await statisticsAfterRolledBackRemoval();
    const holder = await openTransaction(database.url());
    for (const statement of [
      "SELECT 1 FROM agboss_execution_records WHERE id = 'rec-0005-live' FOR UPDATE",
      "SELECT 1 FROM agboss_execution_summaries WHERE id = 'sum-0005-live' FOR UPDATE",
      "SELECT 1 FROM agboss_thread_status_transitions WHERE tenant_id = 't' AND thread_id = 'live' AND seq = 5 FOR UPDATE",
      "SELECT 1 FROM agboss_pause_answers WHERE tenant_id = 't' AND root_execution_id = 'run-0005-live' AND step_key = 'step' FOR UPDATE",
    ])
      await holder.connection.query(statement);

    let removed: number;
    try {
      removed = await deleteIdleThreads(
        impatient(connectionTo(database.url()).pool),
        new Map([["idle-wf", CUTOFF]]),
        () => Promise.resolve(true),
        newIdleCursors(),
      );
    } finally {
      await finish(holder, "ROLLBACK");
    }

    expect(removed).toBe(1);
    for (const table of [
      "agboss_execution_records",
      "agboss_execution_summaries",
      "agboss_thread_status_transitions",
    ]) {
      expect(await countOf(table, "idle")).toBe(0);
      expect(await countOf(table, "live")).toBe(LIVE);
    }
    expect(await countOf("agboss_thread_locks", "idle")).toBe(0);
    expect(await countOf("agboss_thread_locks", "live")).toBe(1);
    // the live thread's answers are the only ones left
    expect(
      await rowsOn(
        database.url(),
        "SELECT COUNT(*) AS n, SUM(root_execution_id LIKE '%-live') AS live FROM agboss_pause_answers",
      ),
    ).toEqual([{ n: LIVE, live: String(LIVE) }]);
    expect(await rowsOn(database.url(), "SELECT id FROM agboss_threads")).toEqual([{ id: "live" }]);
  });
});
