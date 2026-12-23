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
 * Migration 0005 (agbossjs/agboss#1613): the execution stream's two tables, new ones a previous build does not know. A
 * database at 0004 takes them, the file reruns over them, and the event table's key is the ring's: one row per tree and
 * sequence.
 */

const STREAM = migrationsIn()[4];

const tablesOf = async (url: string): Promise<unknown[]> => {
  const [rows] = (await onDatabase(url, [
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name LIKE 'agboss_execution_stream_%' ORDER BY table_name`,
  ])) as [unknown[]];
  return rows;
};

describe("migration 0005_0_1_4_execution_stream", () => {
  it("a database at 0004 takes the two tables, and the file reruns over them", async () => {
    const url = await freshDatabase();
    await migrateWith(
      { url },
      migrationsIn(migrationsFolder({ "0005_0_1_4_execution_stream.sql": null })),
    );
    expect(await tablesOf(url)).toEqual([]);

    const report = await migrateMySql({ url });

    expect(report.applied).toEqual(PACKAGE_APPLIED.slice(4));
    expect(await tablesOf(url)).toEqual([
      { name: "agboss_execution_stream_events" },
      { name: "agboss_execution_stream_heads" },
    ]);
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
    await onDatabase(url, statementsOf(STREAM?.sql ?? ""));
    expect(await tablesOf(url)).toHaveLength(2);
  });

  it("an event is one row per tree and sequence: a second row of the same key is refused", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    const event = (tenant: string, root: string, seq: number) =>
      `INSERT INTO agboss_execution_stream_events (tenant_id, root_execution_id, thread_id, seq, execution_id, workflow, at, event)
       VALUES ('${tenant}', '${root}', 'th', ${String(seq)}, 'e', 'w', '2026-01-01T00:00:00Z', '{}')`;
    await onDatabase(url, [
      event("t", "r", 1),
      event("t", "r", 2),
      event("t", "other", 1),
      event("u", "r", 1),
    ]);

    await expect(onDatabase(url, [event("t", "r", 2)])).rejects.toMatchObject({ errno: 1062 });
  });
});
