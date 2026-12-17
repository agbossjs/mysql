import { beforeEach, describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { connectionTo, recordsWith } from "../support/record-stores.js";
import { rowsOn } from "./pause-fixtures.js";
import { finish, openTransaction } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * The snapshot sweep (`sweepSnapshots`, agbossjs/agboss#1465) locks only the snapshots it removes: beside the children
 * another instance is claiming, an instance's heartbeat and another application's snapshot, each held by another
 * session, it never waits. On MySQL 8.4 the subqueries of a `DELETE` read every row they reach under a shared lock.
 */
const database = testDatabase();
const SIZES = [
  { swept: 200, kept: 30 },
  { swept: 30, kept: 200 },
];

const n = (count: number): string =>
  `WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count - 1)})`;

/** `count` snapshots `<prefix><i>` of `application`. */
const snapshots = (application: string, prefix: string, count: number): Promise<unknown> =>
  rowsOn(
    database.url(),
    `INSERT INTO agboss_snapshots (application_name, snapshot_hash, snapshot_format_version, payload_json, created_at)
     ${n(count)} SELECT ?, CONCAT(?, LPAD(i, 4, '0')), 2, '{}', 0 FROM n`,
    [application, prefix],
  );

const hashesOf = async (application: string): Promise<readonly unknown[]> =>
  (
    await rowsOn(
      database.url(),
      "SELECT snapshot_hash FROM agboss_snapshots WHERE application_name = ? ORDER BY snapshot_hash",
      [application],
    )
  ).map((row) => row.snapshot_hash);

describe("the snapshot sweep beside rows another session holds", () => {
  beforeEach(async () => {
    for (const table of [
      "agboss_snapshots",
      "agboss_child_execution_queue",
      "agboss_build_instances",
    ])
      await rowsOn(database.url(), `DELETE FROM ${table}`);
  });

  it.each(SIZES)(
    "removes $swept snapshots nothing names and keeps $kept",
    async ({ swept, kept }) => {
      await snapshots("app-a", "h-", swept);
      await snapshots("app-a", "k-", kept);
      await snapshots("app-b", "h-", 30);
      // each kept snapshot is named by a queued child; the first one by a live instance too
      await rowsOn(
        database.url(),
        `INSERT INTO agboss_child_execution_queue (tenant_id, execution_id, root_execution_id, parent_execution_id,
         root_workflow, workflow, depth, status, run, queued_at, snapshot_hash)
       ${n(kept)} SELECT 't', CONCAT('c-', LPAD(i, 4, '0')), 'r', 'r', 'w', 'w', 1, 'queued', '{}', 0,
         CONCAT('k-', LPAD(i, 4, '0')) FROM n`,
      );
      await rowsOn(
        database.url(),
        `INSERT INTO agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at)
       VALUES ('app-a', 'i-1', 'b', 'k-0000', 1000)`,
      );
      await rowsOn(
        database.url(),
        "ANALYZE TABLE agboss_snapshots, agboss_child_execution_queue, agboss_build_instances",
      );
      const builds = recordsWith(impatientConnection(connectionTo(database.url()))).builds;
      const holder = await openTransaction(database.url());
      for (const statement of [
        "SELECT 1 FROM agboss_child_execution_queue WHERE tenant_id = 't' AND execution_id = 'c-0005' FOR UPDATE",
        "SELECT 1 FROM agboss_build_instances WHERE application_name = 'app-a' AND instance_id = 'i-1' FOR UPDATE",
        "SELECT 1 FROM agboss_snapshots WHERE application_name = 'app-b' AND snapshot_hash = 'h-0000' FOR UPDATE",
      ])
        await holder.connection.query(statement);

      let removed: number;
      try {
        removed = await builds.sweepSnapshots("app-a", 500);
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(removed).toBe(swept);
      expect(await hashesOf("app-a")).toEqual(
        Array.from({ length: kept }, (_u, i) => `k-${String(i).padStart(4, "0")}`),
      );
      expect(await hashesOf("app-b")).toHaveLength(30);
    },
  );
});
