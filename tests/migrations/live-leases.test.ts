import { SchemaSetup } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { migrateMySql, MySqlLiveLeasesError } from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { DEFAULT_LEASE_WAIT, leaseWaitFor } from "../../src/migrations/live-leases.js";
import { MigrationSession } from "../../src/migrations/migration-session.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { checkSchema } from "../../src/migrations/schema-check.js";
import {
  freshDatabase,
  historyRowsOf,
  laterFile,
  laterRow,
  laterVersion,
  leaseOf,
  migrationsFolder,
  NEWEST,
  PACKAGE_HISTORY,
  rejectionOf,
} from "../support/migrations.js";

/**
 * agbossjs/agboss#1104 (ADR-0034) on MySQL: a schema upgrade is stop the old version → migrate →
 * deploy, unless every pending step is online-safe. A run that would apply another to a migrated database refuses while an execution lease
 * is live on the database's time (not released, finished or superseded, `expires_at` after
 * `SYSDATE(3)`); a start with `SchemaSetup.MigrateOnStart` waits for the leases to lapse first.
 */

/** The package's migrations and a later release's (after the package's, a test's own file); read in a test. */
const files = () =>
  migrationsIn(
    migrationsFolder({
      [laterFile("next_for_1104")]: "CREATE TABLE IF NOT EXISTS agboss_next_for_1104 (id INT);\n",
    }),
  );
/** The same step, annotated online-safe: the previous build goes on beside it. */
const onlineFiles = () =>
  migrationsIn(
    migrationsFolder({
      [laterFile("next_for_1104")]:
        "-- agboss:safety online-safe min-reader 2\nCREATE TABLE IF NOT EXISTS agboss_next_for_1104 (id INT);\n",
    }),
  );
const NEWEST_ROW = laterRow("next_for_1104");

/** A database the package migrated: a release before the one that adds the test's migration. */
async function atBaseline(): Promise<string> {
  const url = await freshDatabase();
  await migrateMySql({ url });
  return url;
}

describe("#1104: a run refuses while an execution lease is live", () => {
  it("live leases and a pending migration: MySqlLiveLeasesError naming them, nothing applied", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "pod-a" });
    await leaseOf(url, { root: "run-2", holder: "pod-b" });
    await leaseOf(url, { root: "run-3", holder: "pod-a" });

    const error = await rejectionOf(migrateWith({ url }, files()));

    expect(error).toBeInstanceOf(MySqlLiveLeasesError);
    expect(error).toMatchObject({
      code: "mysql.live-leases",
      count: 3,
      holders: ["pod-a", "pod-b"],
    });
    expect(String(error)).toContain("3 live execution lease(s) held by pod-a, pod-b");
    expect(String(error)).toContain("--allow-live-leases");
    expect(String(error)).toContain("allowLiveLeases: true");
    expect((await historyRowsOf(url)).at(-1)).toBe(PACKAGE_HISTORY.at(-1));
  });

  it("at most 5 holders are named, the count is all of them", async () => {
    const url = await atBaseline();
    for (let at = 0; at < 8; at += 1)
      await leaseOf(url, { root: `run-${String(at)}`, holder: `pod-${String(at)}` });

    const error = await rejectionOf(migrateWith({ url }, files()));

    expect(error).toMatchObject({ count: 8 });
    expect(String(error)).toContain("and others");
    expect((error as MySqlLiveLeasesError).holders).toHaveLength(5);
  });

  it("only a live lease counts: released, finished, superseded and expired ones do not", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "released", holder: "pod-a", released: true });
    await leaseOf(url, { root: "finished", holder: "pod-a", finished: true });
    await leaseOf(url, { root: "superseded", holder: "pod-a", superseded: true });
    await leaseOf(url, { root: "expired", holder: "pod-a", expiresInMs: -1_000 });

    const report = await migrateWith({ url }, files());

    expect(report.applied.map((migration) => migration.version)).toEqual([laterVersion()]);
  });

  it("each flag alone keeps a lease out of the count (the other two unset)", async () => {
    for (const state of [{ released: true }, { finished: true }, { superseded: true }]) {
      const url = await atBaseline();
      await leaseOf(url, { root: "run", holder: "pod-a", ...state });
      await leaseOf(url, { root: "live", holder: "pod-live" });

      const error = await rejectionOf(migrateWith({ url }, files()));

      expect(error).toMatchObject({ count: 1, holders: ["pod-live"] });
    }
  });

  it("allowLiveLeases: true migrates over a live lease", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "pod-a" });

    const report = await migrateWith({ url, allowLiveLeases: true }, files());

    expect(report.applied.map((migration) => migration.version)).toEqual([laterVersion()]);
  });

  it("an online-safe step migrates over a live lease, with onlineOnly and without; one beside it that is not refuses both", async () => {
    for (const onlineOnly of [true, false]) {
      const url = await atBaseline();
      await leaseOf(url, { root: "run-1", holder: "pod-a" });

      const report = await migrateWith({ url, onlineOnly }, onlineFiles());

      expect(report.applied.map((migration) => migration.version)).toEqual([laterVersion()]);
    }
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "pod-a" });
    const mixed = migrationsIn(
      migrationsFolder({
        [laterFile("safe")]: "-- agboss:safety online-safe min-reader 2\nSELECT 1;\n",
        [laterFile("stopping", 2)]: "SELECT 1;\n",
      }),
    );

    await expect(migrateWith({ url }, mixed)).rejects.toBeInstanceOf(MySqlLiveLeasesError);
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
  });

  it("nothing to apply is no refusal, live leases or not", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "pod-a" });

    expect((await migrateMySql({ url })).applied).toEqual([]);
  });

  it("a first migrate (no applied migration, no lease table yet) looks at no lease", async () => {
    expect((await migrateMySql({ url: await freshDatabase() })).applied).toHaveLength(NEWEST);
  });

  it("the leases are the run's prefix's: another prefix's live lease does not refuse it", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url, tablePrefix: "a_" });
    await migrateMySql({ url, tablePrefix: "b_" });
    await leaseOf(url, { root: "run-1", holder: "pod-b", prefix: "b_" });

    expect((await migrateWith({ url, tablePrefix: "a_" }, files())).applied).toHaveLength(1);
    await expect(migrateWith({ url, tablePrefix: "b_" }, files())).rejects.toBeInstanceOf(
      MySqlLiveLeasesError,
    );
  });
});

describe("#1104: a start that migrates and the live leases", () => {
  const SHORT = { maxMs: 600, pollMs: 100, capMs: 600 };

  /** A start with `SchemaSetup.MigrateOnStart` against `files()`. */
  async function startOf(url: string, extra: object = {}): Promise<void> {
    const session = await MigrationSession.open(url, "");
    try {
      await checkSchema({
        url,
        tablePrefix: "",
        database: session,
        schemaSetup: SchemaSetup.MigrateOnStart,
        files: files(),
        leaseWait: SHORT,
        ...extra,
      });
    } finally {
      await session.end();
    }
  }

  it("a stopped pod's lease lapses on the database's time: the start waits, then migrates", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "old-pod", expiresInMs: 1_000 });

    await startOf(url, { leaseWait: { maxMs: 20_000, pollMs: 200 } });

    expect((await historyRowsOf(url)).at(-1)).toBe(NEWEST_ROW);
  });

  it("the old pod alive: refused with MySqlLiveLeasesError after the counted looks, nothing applied", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "old-pod" });

    const error = await rejectionOf(startOf(url));

    expect(error).toMatchObject({ code: "mysql.live-leases", count: 1, holders: ["old-pod"] });
    expect((await historyRowsOf(url)).at(-1)).toBe(PACKAGE_HISTORY.at(-1));
  });

  it("allowLiveLeases: the start migrates over the live lease at once", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "old-pod" });

    await startOf(url, { allowLiveLeases: true, leaseWait: { maxMs: 1, pollMs: 1 } });

    expect((await historyRowsOf(url)).at(-1)).toBe(NEWEST_ROW);
  });

  it("an online-safe step: the start migrates beside the old pod's live lease, waiting for nothing", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "old-pod" });

    await startOf(url, { files: onlineFiles(), leaseWait: { maxMs: 1, pollMs: 1 } });

    expect((await historyRowsOf(url)).at(-1)).toBe(NEWEST_ROW);
  });

  it("no migration pending: a restart with a live lease starts at once", async () => {
    const url = await atBaseline();
    await leaseOf(url, { root: "run-1", holder: "pod" });

    await expect(
      startOf(url, { files: migrationsIn(), leaseWait: { maxMs: 1, pollMs: 1 } }),
    ).resolves.toBeUndefined();
  });

  it("leaseWaitFor: twice the longest remainder, the default its floor, the cap its ceiling", () => {
    expect(leaseWaitFor(0, DEFAULT_LEASE_WAIT)).toBe(60_000);
    expect(leaseWaitFor(45_000, DEFAULT_LEASE_WAIT)).toBe(90_000);
    expect(leaseWaitFor(3_600_000, DEFAULT_LEASE_WAIT)).toBe(600_000);
    expect(leaseWaitFor(3_600_000, { maxMs: 1, pollMs: 1, capMs: 5 })).toBe(5);
  });
});
