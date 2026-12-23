import { describe, expect, it } from "vitest";
import { migrateMySql } from "../../src/index.js";
import { migrationsIn, statementsOf } from "../../src/migrations/files.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { onDatabase } from "../support/database.js";
import {
  freshDatabase,
  historyRowsOf,
  migrationsFolder,
  PACKAGE_APPLIED,
  PACKAGE_HISTORY,
} from "../support/migrations.js";

/**
 * Migration 0004 (agbossjs/agboss#1614): the root queue's table, one new table a previous build does not know. A database at
 * 0003 takes it, the file reruns, and its unique key is what the business key rests on: one live digest per tenant, any number
 * of rows with none.
 */

const QUEUE = migrationsIn()[3];

const KEYED = (id: string, tenant = "t", digest = "NULL") =>
  `INSERT INTO agboss_root_execution_queue (tenant_id, execution_id, thread_id, workflow, start_name, status, tenant_weight, queued_at, idempotency_key_digest)
   VALUES ('${tenant}', '${id}', 'th', 'w', 's', 'queued', 1, 0, ${digest})`;

const tablesOf = async (url: string): Promise<unknown[]> => {
  const [rows] = (await onDatabase(url, [
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agboss_root_execution_queue'",
  ])) as [unknown[]];
  return rows;
};

describe("migration 0004_0_1_4_root_execution_queue", () => {
  it("a database at 0003 takes the table, and the file reruns over it", async () => {
    const url = await freshDatabase();
    const without = migrationsFolder({
      "0004_0_1_4_root_execution_queue.sql": null,
      "0005_0_1_4_execution_stream.sql": null,
    });
    await migrateWith({ url }, migrationsIn(without));
    expect(await tablesOf(url)).toEqual([]);

    const report = await migrateMySql({ url });

    expect(report.applied).toEqual(PACKAGE_APPLIED.slice(3));
    expect(await tablesOf(url)).toHaveLength(1);
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
    await onDatabase(url, statementsOf(QUEUE?.sql ?? ""));
    expect(await tablesOf(url)).toHaveLength(1);
  });

  it("a business key is unique per tenant while its digest is kept; rows with no digest are never in conflict", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    await onDatabase(url, [KEYED("r-1"), KEYED("r-2"), KEYED("r-3", "t", "'key-a'")]);

    await expect(onDatabase(url, [KEYED("r-4", "t", "'key-a'")])).rejects.toMatchObject({
      errno: 1062,
    });
    await onDatabase(url, [KEYED("r-5", "other", "'key-a'")]);

    const [rows] = (await onDatabase(url, [
      "SELECT COUNT(*) AS n FROM agboss_root_execution_queue",
    ])) as [{ n: number }[]];
    expect(Number(rows[0]?.n)).toBe(4);
  });
});
