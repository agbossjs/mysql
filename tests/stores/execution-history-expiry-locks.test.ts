import { beforeEach, describe, expect, it } from "vitest";
import { MySqlExecutionHistoryRepository } from "../../src/stores/mysql-execution-history.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { finish, openTransaction } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";
import { lockWaitSeen } from "../support/history-stores.js";

/**
 * The history's sweep (`deleteExpired`) locks and removes only the rows it names. On MySQL 8.4 a locking
 * range on `ended_at` locks the row past its end — the oldest record that has not expired — and a range
 * that is a large share of the table is answered by a scan of it: the sweep waited for a live record
 * another session held (a save, a feedback, a compaction) and failed with ER_LOCK_WAIT_TIMEOUT (1205).
 */
const database = testDatabase();
const CUTOFF = 10_000;

beforeEach(() => truncateAll(database.url(), database.prefix));

/** `count` records `<prefix>0000`… of tenant `t`, ended at `endedAt + i` (running when `endedAt` is null). */
const records = (prefix: string, count: number, endedAt: number | null): Promise<unknown> =>
  rowsOn(
    database.url(),
    `INSERT INTO agboss_execution_history (tenant_id, execution_id, thread_id, started_at, ended_at, workflow,
       route, status, record, actor_ids)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT 't', CONCAT(?, LPAD(i, 4, '0')), 'th', 0, ? + i, 'w', '[]', IF(? IS NULL, 'running', 'finished'),
       '{}', '[]' FROM n`,
    [count - 1, prefix, endedAt, endedAt],
  );

const idsOf = async (): Promise<readonly unknown[]> =>
  (
    await rowsOn(
      database.url(),
      "SELECT execution_id FROM agboss_execution_history ORDER BY execution_id",
    )
  ).map((row) => row.execution_id);

const range = (prefix: string, count: number): readonly string[] =>
  Array.from({ length: count }, (_u, i) => `${prefix}${String(i).padStart(4, "0")}`);

describe("the history's sweep of the expired records", () => {
  it.each([
    { expired: 200, fresh: 30 },
    { expired: 30, fresh: 200 },
    // three pages of candidates, the last short
    { expired: 450, fresh: 30 },
  ])(
    "removes $expired expired records beside $fresh fresh ones without waiting for the rows another session holds",
    async ({ expired, fresh }) => {
      await records("e-", expired, 1000);
      // after the cutoff: the first one is the row past the range of ended_at
      await records("f-", fresh, CUTOFF);
      // running, each next to an expired one in key order
      await records("e-0005-r", 1, null);
      await records("e-0010-r", 1, null);
      await rowsOn(database.url(), "ANALYZE TABLE agboss_execution_history");
      const holder = await openTransaction(database.url());
      await holder.connection.query(
        "SELECT 1 FROM agboss_execution_history WHERE execution_id IN ('f-0000', 'e-0005-r0000', 'e-0010-r0000') FOR UPDATE",
      );
      const store = new MySqlExecutionHistoryRepository(
        impatientConnection(connectionTo(database.url())),
      );

      let removed: number;
      try {
        removed = await store.deleteExpired(new Date(CUTOFF));
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(removed).toBe(expired);
      expect(await idsOf()).toEqual(["e-0005-r0000", "e-0010-r0000", ...range("f-", fresh)]);
    },
  );

  it("keeps a record that ended again after the cutoff while the sweep waited for it", async () => {
    await records("e-", 3, 1000);
    // a save in flight moves the record's end past the cutoff
    const holder = await openTransaction(database.url());
    await holder.connection.query(
      "UPDATE agboss_execution_history SET ended_at = ? WHERE execution_id = 'e-0001'",
      [CUTOFF + 1],
    );
    const store = new MySqlExecutionHistoryRepository(connectionTo(database.url()));

    const removed = store.deleteExpired(new Date(CUTOFF));
    // the sweep waits for the row (a wait on this file's own database), then the holder commits
    await lockWaitSeen(database.url());
    await finish(holder, "COMMIT");

    expect(await removed).toBe(2);
    expect(await idsOf()).toEqual(["e-0001"]);
  });
});
