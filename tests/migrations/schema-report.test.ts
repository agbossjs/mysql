import { secret } from "@agboss/core";
import { MigrationSafety, type ResolvedSettings } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { MySqlDriver, migrateMySql } from "../../src/index.js";
import { inspectWithDriver } from "../../src/driver.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { inspectedSchema, LIVE_INSTANCE_WINDOW_MS } from "../../src/migrations/schema-report.js";
import { onDatabase } from "../support/database.js";
import { revealing } from "../support/application-context.js";
import {
  freshDatabase,
  laterFile,
  laterVersion,
  leaseOf,
  migrationsFolder,
  NEWEST,
} from "../support/migrations.js";

/**
 * `agboss db status` and `agboss db check` on MySQL (agbossjs/agboss#1624, #1617): the schema read without changing it. Each
 * rollout state of the core's report, the steps with their safety, what is live, and that the read creates nothing.
 */

const { OnlineSafe, StopRequired } = MigrationSafety;

/** The package's migrations and a later release's, which says nothing of its safety (fail-closed: stop-required). */
const unannotated = () =>
  migrationsIn(
    migrationsFolder({
      [laterFile("later")]: "CREATE TABLE IF NOT EXISTS agboss_later (id INT);\n",
    }),
  );

/** The package's migrations and a later release's that says it is safe beside the previous build. */
const annotated = () =>
  migrationsIn(
    migrationsFolder({
      [laterFile("later")]:
        "-- agboss:safety online-safe min-reader 3\nCREATE TABLE IF NOT EXISTS agboss_later (id INT);\n",
    }),
  );

const STEPS = [
  { version: 1, name: "baseline_0_1_3", safety: StopRequired, minReaderVersion: 0 },
  { version: 2, name: "0_1_3_steer_fence", safety: OnlineSafe, minReaderVersion: 1 },
  { version: 3, name: "0_1_4_build_is_worker", safety: OnlineSafe, minReaderVersion: 2 },
  { version: 4, name: "0_1_4_root_execution_queue", safety: StopRequired, minReaderVersion: 4 },
  { version: 5, name: "0_1_4_execution_stream", safety: StopRequired, minReaderVersion: 5 },
];

describe("the schema report", () => {
  it("a database with no history is uninitialized: every step pending, nothing live, and nothing is created", async () => {
    const url = await freshDatabase();

    const report = await inspectedSchema({ url });

    expect(report).toMatchObject({
      backend: "mysql",
      appliedVersion: 0,
      expectedVersion: NEWEST,
      applied: [],
      pending: STEPS,
      liveLeases: 0,
      liveInstances: 0,
      rollout: "uninitialized",
    });
    const [tables] = (await onDatabase(url, [
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()",
    ])) as [{ n: number }[]];
    expect(tables[0]?.n).toBe(0);
  });

  it("a migrated database is current: every step applied, none pending; the target names the database and the prefix, never the URL", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url, tablePrefix: "p_" });

    const report = await inspectedSchema({ url, tablePrefix: "p_" });

    expect(report).toMatchObject({
      appliedVersion: NEWEST,
      applied: STEPS,
      pending: [],
      rollout: "current",
      baseline: "baseline_0_1_3",
    });
    expect(report.target).toMatch(/^mysql \(database t_\w+, tables p_agboss_\*\)$/u);
    // the URL's user; a step's own name may hold the word (`0004_0_1_4_root_execution_queue`)
    expect(JSON.stringify({ ...report, applied: [] })).not.toContain("root");
  });

  it("a database that misses only online-safe steps is online-safe, and an interrupted migration is a pending step of its own safety", async () => {
    const url = await freshDatabase();
    // the package as it was before its first step that stops the instances
    const stopping = {
      "0004_0_1_4_root_execution_queue.sql": null,
      "0005_0_1_4_execution_stream.sql": null,
    };
    const files = migrationsIn(migrationsFolder(stopping));
    const upToSteer = migrationsFolder({ ...stopping, "0003_0_1_4_build_is_worker.sql": null });
    await migrateWith({ url }, migrationsIn(upToSteer));
    expect(await inspectedSchema({ url })).toMatchObject({
      pending: STEPS.slice(2),
      rollout: "stop-required",
    });
    expect(await inspectedSchema({ url }, files)).toMatchObject({
      appliedVersion: 2,
      pending: [STEPS[2]],
      rollout: "online-safe",
    });
    const worker = migrationsIn()[2];

    await onDatabase(url, [
      `INSERT INTO agboss_migrations VALUES (3, '${worker?.name ?? ""}', '${worker?.checksum ?? ""}', 'applying', 0, NULL)`,
    ]);

    expect(await inspectedSchema({ url }, files)).toMatchObject({
      appliedVersion: 2,
      applied: [STEPS[0], STEPS[1]],
      pending: [STEPS[2]],
      rollout: "online-safe",
    });
  });

  it("a pending step that says nothing of its safety is stop-required; one that says online-safe is not", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });

    const stopping = await inspectedSchema({ url }, unannotated());
    const online = await inspectedSchema({ url }, annotated());

    expect(stopping).toMatchObject({ rollout: "stop-required", appliedVersion: NEWEST });
    expect(stopping.pending).toEqual([
      {
        version: laterVersion(),
        name: "later",
        safety: StopRequired,
        minReaderVersion: laterVersion(),
      },
    ]);
    expect(online.rollout).toBe("online-safe");
    expect(online.pending).toEqual([
      { version: laterVersion(), name: "later", safety: OnlineSafe, minReaderVersion: 3 },
    ]);
  });

  it("a database a newer package migrated is too-new, and another release's baseline is incompatible", async () => {
    const url = await freshDatabase();
    await migrateWith({ url }, annotated());
    expect(await inspectedSchema({ url })).toMatchObject({
      appliedVersion: laterVersion(),
      expectedVersion: NEWEST,
      rollout: "too-new",
    });
    const other = await freshDatabase();
    await migrateMySql({ url: other });
    await onDatabase(other, [
      "UPDATE agboss_migrations SET name = 'baseline_0_1_2' WHERE version = 1",
    ]);

    expect((await inspectedSchema({ url: other })).rollout).toBe("incompatible");
  });

  it("counts the live execution leases and the instances that beat within the liveness window", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    await leaseOf(url, { root: "run-1", holder: "pod-a" });
    await leaseOf(url, { root: "run-2", holder: "pod-b" });
    await leaseOf(url, { root: "run-3", holder: "pod-a", released: true });
    const now = "CAST(UNIX_TIMESTAMP(SYSDATE(3)) * 1000 AS UNSIGNED)";
    await onDatabase(url, [
      `INSERT INTO agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at, is_worker)
         VALUES ('app', 'worker', 'b', 'h', ${now}, 1), ('app', 'api', 'b', 'h', ${now}, 0),
                ('app', 'gone', 'b', 'h', ${now} - ${String(LIVE_INSTANCE_WINDOW_MS + 60_000)}, 1)`,
    ]);

    expect(await inspectedSchema({ url })).toMatchObject({ liveLeases: 2, liveInstances: 2 });
  });
});

describe("the driver's inspectSchema", () => {
  it("is the driver's hook; it reads the schema on the resolved settings", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url, tablePrefix: "app_" });
    const resolved: ResolvedSettings = { kind: "mysql", url: revealing(url), tablePrefix: "app_" };

    expect(MySqlDriver({ url: secret("MYSQL_URL") }).inspectSchema).toBe(inspectWithDriver);
    expect(await inspectWithDriver(resolved)).toMatchObject({
      rollout: "current",
      appliedVersion: NEWEST,
    });
  });
});
