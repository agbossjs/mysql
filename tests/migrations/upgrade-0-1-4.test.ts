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
 * Migration 0003 (agbossjs/agboss#1614): `is_worker` on the liveness rows of the build store. A database at 0002 takes
 * the column with its rows unchanged — every instance of 0.1.3 was a worker, so they read `1` —, an instance that beats
 * after it says whether it is one, and the file reruns: a run interrupted after its ALTER completes on the next run.
 */

const WORKER = migrationsIn()[2];

/** A database migrated up to 0002 (the package without 0003), under `prefix`. */
async function atSteer(prefix = ""): Promise<string> {
  const url = await freshDatabase();
  const withoutWorker = migrationsFolder({
    "0003_0_1_4_build_is_worker.sql": null,
    "0004_0_1_4_root_execution_queue.sql": null,
    "0005_0_1_4_execution_stream.sql": null,
  });
  await migrateWith({ url, tablePrefix: prefix }, migrationsIn(withoutWorker));
  return url;
}

/** The column `is_worker` under `prefix`, as the server describes it. */
async function workerColumnOf(url: string, prefix = ""): Promise<unknown[]> {
  const [columns] = (await onDatabase(url, [
    `SELECT column_type AS type, is_nullable AS nullable, column_default AS def FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = '${prefix}agboss_build_instances' AND column_name = 'is_worker'`,
  ])) as [unknown[]];
  return columns;
}

const MIGRATED = [{ type: "tinyint(1)", nullable: "NO", def: "1" }];

describe("migration 0003_0_1_4_build_is_worker", () => {
  it("a database at 0002 takes the column; an instance row written before reads as a worker", async () => {
    const url = await atSteer("p_");
    await onDatabase(url, [
      "INSERT INTO p_agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at) VALUES ('app', 'pod-1', 'b', 'h', 5)",
    ]);
    expect(await workerColumnOf(url, "p_")).toEqual([]);

    const report = await migrateMySql({ url, tablePrefix: "p_" });

    expect(report.applied).toEqual(PACKAGE_APPLIED.slice(2));
    expect(await workerColumnOf(url, "p_")).toEqual(MIGRATED);
    expect(await historyRowsOf(url, "p_")).toEqual(PACKAGE_HISTORY);
    const [rows] = (await onDatabase(url, [
      "SELECT instance_id, beat_at, is_worker FROM p_agboss_build_instances",
    ])) as [unknown[]];
    expect(rows).toEqual([{ instance_id: "pod-1", beat_at: 5, is_worker: 1 }]);
  });

  it("interrupted after its ALTER, the next run completes it: the file reruns over the column", async () => {
    const url = await atSteer();
    // the crash: the row begun, every statement of 0003 already applied, the flip never written
    await onDatabase(url, [
      `INSERT INTO agboss_migrations VALUES (3, '${WORKER?.name ?? ""}', '${WORKER?.checksum ?? ""}', 'applying', 0, NULL)`,
      ...statementsOf(WORKER?.sql ?? ""),
    ]);
    expect(await workerColumnOf(url)).toEqual(MIGRATED);

    const report = await migrateMySql({ url });

    expect(report.applied).toEqual(PACKAGE_APPLIED.slice(2));
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
    expect(await workerColumnOf(url)).toEqual(MIGRATED);
  });

  it("its statements run twice change nothing the second time", async () => {
    const url = await atSteer();
    const statements = statementsOf(WORKER?.sql ?? "");
    await onDatabase(url, statements);
    await onDatabase(url, statements);
    expect(await workerColumnOf(url)).toEqual(MIGRATED);
  });

  it("the statements ask information_schema under the prefix, and the ALTER is online", () => {
    const statements = statementsOf(WORKER?.sql ?? "", "p_");

    expect(statements).toHaveLength(4);
    expect(statements[0]).toContain(
      "'ALTER TABLE p_agboss_build_instances ADD COLUMN is_worker TINYINT(1) NOT NULL DEFAULT 1, ALGORITHM=INSTANT'",
    );
    expect(statements[0]).toContain(
      "table_name = 'p_agboss_build_instances' AND column_name = 'is_worker'",
    );
  });
});
