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
 * Migration 0002 (agbossjs/agboss#1529, #1520): a database at the baseline alone takes `pending_steer`
 * on its tree fences and the index of a pause's id, its rows unchanged; and the file reruns — a run
 * interrupted after its ALTER (MySQL commits each DDL statement on its own) completes on the next
 * run, never failing on the column or the index already there.
 */

const [, STEER] = migrationsIn();

/** A database migrated by the baseline alone (the package without 0002), under `prefix`. */
async function atBaseline(prefix = ""): Promise<string> {
  const url = await freshDatabase();
  const baselineOnly = migrationsFolder({
    "0002_0_1_3_steer_fence.sql": null,
    "0003_0_1_4_build_is_worker.sql": null,
    "0004_0_1_4_root_execution_queue.sql": null,
    "0005_0_1_4_execution_stream.sql": null,
  });
  await migrateWith({ url, tablePrefix: prefix }, migrationsIn(baselineOnly));
  return url;
}

/** The column `pending_steer` and the index `agboss_pauses_by_pause_id` under `prefix`, as the server describes them. */
async function steerSchemaOf(url: string, prefix = ""): Promise<unknown[]> {
  const [columns, indexes] = (await onDatabase(url, [
    `SELECT column_type AS type, is_nullable AS nullable FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = '${prefix}agboss_tree_fences' AND column_name = 'pending_steer'`,
    `SELECT column_name AS col, seq_in_index AS at FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = '${prefix}agboss_pauses'
       AND index_name = '${prefix}agboss_pauses_by_pause_id' ORDER BY seq_in_index`,
  ])) as [unknown[], unknown[]];
  return [columns, indexes];
}

const MIGRATED = [
  [{ type: "longtext", nullable: "YES" }],
  [
    { col: "pause_id", at: 1 },
    { col: "seq", at: 2 },
  ],
];

describe("migration 0002_0_1_3_steer_fence", () => {
  it("a baseline database takes the column and the index; a fence row written before reads NULL, unchanged", async () => {
    const url = await atBaseline("p_");
    await onDatabase(url, [
      "INSERT INTO p_agboss_tree_fences (tenant_id, root_execution_id, owner_id, cancel_requested_at) VALUES ('t', 'r', 'o', 5)",
    ]);
    expect(await steerSchemaOf(url, "p_")).toEqual([[], []]);

    const report = await migrateMySql({ url, tablePrefix: "p_" });

    expect(report.applied).toEqual(PACKAGE_APPLIED.slice(1));
    expect(await steerSchemaOf(url, "p_")).toEqual(MIGRATED);
    expect(await historyRowsOf(url, "p_")).toEqual(PACKAGE_HISTORY);
    const [rows] = (await onDatabase(url, [
      "SELECT owner_id, cancel_requested_at, pending_steer FROM p_agboss_tree_fences",
    ])) as [unknown[]];
    expect(rows).toEqual([{ owner_id: "o", cancel_requested_at: 5, pending_steer: null }]);
  });

  it("interrupted after its ALTER, the next run completes it: the file reruns over the column and the index", async () => {
    const url = await atBaseline();
    // the crash: the row begun, every statement of 0002 already applied, the flip never written
    await onDatabase(url, [
      `INSERT INTO agboss_migrations VALUES (2, '${STEER?.name ?? ""}', '${STEER?.checksum ?? ""}', 'applying', 0, NULL)`,
      ...statementsOf(STEER?.sql ?? ""),
    ]);
    expect(await steerSchemaOf(url)).toEqual(MIGRATED);

    const report = await migrateMySql({ url });

    expect(report.applied).toEqual(PACKAGE_APPLIED.slice(1));
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
    expect(await steerSchemaOf(url)).toEqual(MIGRATED);
  });

  it("its statements run twice change nothing the second time", async () => {
    const url = await atBaseline();
    const statements = statementsOf(STEER?.sql ?? "");
    await onDatabase(url, statements);
    await onDatabase(url, statements);
    expect(await steerSchemaOf(url)).toEqual(MIGRATED);
  });
});
