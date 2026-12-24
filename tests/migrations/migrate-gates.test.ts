import { describe, expect, it } from "vitest";
import { migrateMySql, MySqlStopRequiredError } from "../../src/index.js";
import { migrateWithDriver } from "../../src/driver.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { onDatabase } from "../support/database.js";
import { revealing } from "../support/application-context.js";
import {
  freshDatabase,
  historyRowsOf,
  laterFile,
  laterVersion,
  migrationsFolder,
  PACKAGE_APPLIED,
  PACKAGE_HISTORY,
  rejectionOf,
} from "../support/migrations.js";

/**
 * `onlineOnly` and `dryRun` of the migration (agbossjs/agboss#1617, #1624; `agboss db migrate --online-only --dry-run`):
 * a pending step the previous build does not survive refuses the run before any step is applied — on a database migrated
 * before —, and a dry run lists what it would apply and changes nothing, not even the history table.
 */

const LATER = laterFile("later");
const unannotated = () =>
  migrationsIn(
    migrationsFolder({ [LATER]: "CREATE TABLE IF NOT EXISTS agboss_later (id INT);\n" }),
  );
const annotated = () =>
  migrationsIn(
    migrationsFolder({
      [LATER]:
        "-- agboss:safety online-safe min-reader 3\nCREATE TABLE IF NOT EXISTS agboss_later (id INT);\n",
    }),
  );

const tablesOf = async (url: string): Promise<number> => {
  const [rows] = (await onDatabase(url, [
    "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()",
  ])) as [{ n: number }[]];
  return Number(rows[0]?.n);
};

describe("onlineOnly", () => {
  it("refuses a pending step that says nothing of its safety on a migrated database, naming it; nothing is applied", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });

    const error = await rejectionOf(migrateWith({ url, onlineOnly: true }, unannotated()));

    expect(error).toBeInstanceOf(MySqlStopRequiredError);
    expect(error).toMatchObject({ code: "mysql.stop-required", steps: ["later"] });
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
  });

  it("applies a pending step that says it is online-safe", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });

    const report = await migrateWith({ url, onlineOnly: true }, annotated());

    expect(report.applied).toEqual([{ version: laterVersion(), name: "later" }]);
  });

  it("never refuses a new database: nobody reads an older schema there", async () => {
    const url = await freshDatabase();

    const report = await migrateWith({ url, onlineOnly: true }, unannotated());

    expect(report.applied.map(({ name }) => name)).toEqual([
      ...PACKAGE_APPLIED.map(({ name }) => name),
      "later",
    ]);
  });

  it("is passed by the driver's migrate hook", async () => {
    const url = await freshDatabase();
    await migrateWithDriver({ kind: "mysql", url: revealing(url) }, { allowLiveLeases: false });

    await expect(
      migrateWithDriver(
        { kind: "mysql", url: revealing(url) },
        { allowLiveLeases: false, onlineOnly: true },
      ),
    ).resolves.toEqual({ applied: [] });
  });
});

describe("dryRun", () => {
  it("on a new database lists every migration and creates nothing, the history table included", async () => {
    const url = await freshDatabase();

    const report = await migrateWith({ url, dryRun: true }, migrationsIn());

    expect(report.dryRun).toBe(true);
    expect(report.applied).toEqual(PACKAGE_APPLIED);
    expect(await tablesOf(url)).toBe(0);
  });

  it("on a migrated database lists the pending ones and applies none; a real run then applies them", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });

    const dry = await migrateWith({ url, dryRun: true }, annotated());
    expect(dry).toMatchObject({
      dryRun: true,
      applied: [{ version: laterVersion(), name: "later" }],
    });
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);

    const real = await migrateWith({ url }, annotated());
    expect(real.applied).toEqual([{ version: laterVersion(), name: "later" }]);
    expect(real.dryRun).toBeUndefined();
  });

  it("is passed by the driver's migrate hook: the names it would apply, nothing applied", async () => {
    const url = await freshDatabase();

    const dry = await migrateWithDriver(
      { kind: "mysql", url: revealing(url) },
      { allowLiveLeases: false, dryRun: true },
    );

    expect(dry.applied).toEqual(PACKAGE_APPLIED.map(({ name }) => name));
    expect(await tablesOf(url)).toBe(0);
  });
});
