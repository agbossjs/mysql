import { beforeEach, describe, expect, it } from "vitest";
import { MySqlExecutionAuditLogRepository } from "../../src/stores/mysql-execution-audit-log.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { finish, openTransaction } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * The audit log's sweep (`deleteExpired`) locks and removes only an ended tree's rows it names. On MySQL 8.4 a
 * locking range on the tree's index (`tenant_id = ? AND root_execution_id = ? AND occurred_at < ?`) locks the row
 * past its end — the tree's first row after the cutoff, or the next tree's first row — and a range that is most of
 * the table is a scan of it: the sweep waited for a live tree's row another session held (its insert in flight,
 * an erasure) and failed with ER_LOCK_WAIT_TIMEOUT (1205).
 */
const database = testDatabase();
const CUTOFF = 10_000;

beforeEach(() => truncateAll(database.url(), database.prefix));

/**
 * `count` rows of the tree `root` of tenant `t`, occurred at `occurredAt + i`, each followed in id order by one of
 * the live tree `live` (the rows of the trees interleave in the primary key).
 */
async function rowsOf(root: string, count: number, occurredAt: number): Promise<void> {
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_execution_lease_events (tenant_id, root_execution_id, occurred_at, record)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?),
       r (i, root) AS (SELECT i, ? FROM n UNION ALL SELECT i, 'live' FROM n)
     SELECT 't', root, ? + i, CONCAT('{"n":', i, '}') FROM r ORDER BY i, root = 'live'`,
    [count - 1, root, occurredAt],
  );
}

const countsOf = async (): Promise<readonly unknown[]> =>
  (
    await rowsOn(
      database.url(),
      `SELECT root_execution_id AS root, SUM(occurred_at < ?) AS old, SUM(occurred_at >= ?) AS fresh
       FROM agboss_execution_lease_events GROUP BY root_execution_id ORDER BY root_execution_id`,
      [CUTOFF, CUTOFF],
    )
  ).map((row) => [row.root, Number(row.old), Number(row.fresh)]);

describe("the audit log's sweep of an ended tree", () => {
  it.each([
    { old: 200, fresh: 30 },
    { old: 30, fresh: 200 },
    { old: 200, fresh: 0 },
  ])(
    "removes $old old rows of the ended tree beside $fresh fresh ones without waiting for the rows another session holds",
    async ({ old, fresh }) => {
      await rowsOf("ended", old, 1000);
      if (fresh > 0) await rowsOf("ended", fresh, CUTOFF);
      await rowsOn(database.url(), "ANALYZE TABLE agboss_execution_lease_events");
      const holder = await openTransaction(database.url());
      // the ended tree's first fresh row, the live tree's first and its rows next to the ended tree's in id order
      await holder.connection.query(
        `SELECT 1 FROM agboss_execution_lease_events WHERE id IN (
           (SELECT id FROM (SELECT MIN(id) AS id FROM agboss_execution_lease_events
              WHERE root_execution_id = 'ended' AND occurred_at >= ?) f),
           (SELECT id FROM (SELECT MIN(id) AS id FROM agboss_execution_lease_events WHERE root_execution_id = 'live') l),
           (SELECT id FROM (SELECT MIN(id) + 11 AS id FROM agboss_execution_lease_events) m)) FOR UPDATE`,
        [CUTOFF],
      );
      const store = new MySqlExecutionAuditLogRepository(
        impatientConnection(connectionTo(database.url())),
      );

      let removed: number;
      try {
        removed = await store.deleteExpired(new Date(CUTOFF), ({ rootExecutionId }) =>
          Promise.resolve(rootExecutionId === "ended"),
        );
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(removed).toBe(old);
      expect(await countsOf()).toEqual([
        ...(fresh > 0 ? [["ended", 0, fresh]] : []),
        ["live", old, fresh],
      ]);
    },
  );
});
