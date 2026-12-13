import { randomBytes } from "node:crypto";
import { SchemaSetup } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import {
  migrateMySql,
  MySqlMigrationChangedError,
  MySqlMigrationIncompleteError,
} from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { lockNameOf } from "../../src/migrations/migration-lock.js";
import { MigrationSession } from "../../src/migrations/migration-session.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { checkSchema } from "../../src/migrations/schema-check.js";
import {
  connectionTo,
  freshDatabase,
  historyRowsOf,
  laterFile,
  laterRow,
  laterVersion,
  migrationsFolder,
  NEWEST,
  PACKAGE_HISTORY,
  rejectionOf,
  tablesOf,
  untilWaiting,
  waiterOf,
} from "../support/migrations.js";

/**
 * agbossjs/mysql#3 AC1: concurrent migration runs serialize on one `GET_LOCK` per database and
 * prefix; a run interrupted in the middle of a migration's DDL (MySQL commits each statement on its
 * own) leaves the migration `applying`, the start refuses with `MySqlMigrationIncompleteError`, and
 * the next run completes it. Every wait is seen on the server (`performance_schema`), never timed.
 */

/** The database a URL names. */
const databaseOf = (url: string): string => new URL(url).pathname.slice(1);

/** A migration after the package's that blocks on the user lock `block` between its two tables. */
const blockedOn = (block: string): Record<string, string> => ({
  [laterFile("interrupted")]: [
    "-- a test's migration: it waits for a lock the test holds between its two statements",
    "CREATE TABLE IF NOT EXISTS agboss_half_a (id INT PRIMARY KEY);",
    `SELECT GET_LOCK('${block}', 600);`,
    "CREATE TABLE IF NOT EXISTS agboss_half_b (id INT PRIMARY KEY);",
    "",
  ].join("\n"),
});

/** The start's check under `SchemaSetup.Check` against `files`, on a session of the test's own. */
async function checkedStart(url: string, files: ReturnType<typeof migrationsIn>): Promise<void> {
  const session = await MigrationSession.open(url, "");
  try {
    await checkSchema({
      url,
      tablePrefix: "",
      database: session,
      schemaSetup: SchemaSetup.Check,
      files,
    });
  } finally {
    await session.end();
  }
}

describe("agbossjs/mysql#3 AC1: migrateMySql", () => {
  it("serializes via GET_LOCK & recovers interrupted 'applying' DDL", async () => {
    const url = await freshDatabase();
    const lock = lockNameOf(databaseOf(url), "");
    const [holder, observer] = [await connectionTo(url), await connectionTo(url)];
    try {
      // serialization: three runs wait on the server for the lock another session holds
      await holder.query("SELECT GET_LOCK(?, 0)", [lock]);
      const runs = [1, 2, 3].map(() => migrateMySql({ url }));
      await untilWaiting(observer, lock, 3);
      expect(await tablesOf(url)).toEqual([]);
      await holder.query("SELECT RELEASE_LOCK(?)", [lock]);
      const reports = await Promise.all(runs);
      expect(reports.map((report) => report.applied.length).sort()).toEqual([0, 0, NEWEST]);
      expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);

      // an interruption in the middle of the next migration: its session killed between two DDL statements
      const block = `t_block_${randomBytes(6).toString("hex")}`;
      const files = migrationsIn(migrationsFolder(blockedOn(block)));
      await holder.query("SELECT GET_LOCK(?, 0)", [block]);
      const interrupted = rejectionOf(migrateWith({ url }, files));
      await untilWaiting(observer, block, 1);
      await observer.query(`KILL ${String(await waiterOf(observer, block))}`);
      expect(await interrupted).toBeInstanceOf(Error);
      expect(await historyRowsOf(url)).toEqual([
        ...PACKAGE_HISTORY,
        laterRow("interrupted", "applying"),
      ]);
      expect(await tablesOf(url)).toContain("agboss_half_a");
      expect(await tablesOf(url)).not.toContain("agboss_half_b");

      // the start refuses the half-made schema
      const refused = await rejectionOf(checkedStart(url, files));
      expect(refused).toBeInstanceOf(MySqlMigrationIncompleteError);
      expect(refused).toMatchObject({
        code: "mysql.migration-incomplete",
        version: laterVersion(),
      });
      expect(String(refused)).toContain("re-run `agboss migrate db`");

      // the next run completes it, and the start passes
      await holder.query("SELECT RELEASE_LOCK(?)", [block]);
      const completed = await migrateWith({ url }, files);
      expect(completed.applied).toEqual([{ version: laterVersion(), name: "interrupted" }]);
      expect(await historyRowsOf(url)).toEqual([...PACKAGE_HISTORY, laterRow("interrupted")]);
      expect(await tablesOf(url)).toContain("agboss_half_b");
      await expect(checkedStart(url, files)).resolves.toBeUndefined();
    } finally {
      await holder.end();
      await observer.end();
    }
  });

  it("a statement that fails leaves its migration applying with its file's checksum; the run rejects with it", async () => {
    const url = await freshDatabase();
    const files = migrationsIn(
      migrationsFolder({
        [laterFile("broken")]:
          "CREATE TABLE IF NOT EXISTS agboss_made (id INT);\nSELECT no_such_function();\nCREATE TABLE agboss_never (id INT);\n",
      }),
    );

    await expect(migrateWith({ url }, files)).rejects.toThrow(/no_such_function/u);

    expect(await historyRowsOf(url)).toEqual([...PACKAGE_HISTORY, laterRow("broken", "applying")]);
    const connection = await connectionTo(url);
    try {
      const [rows] = await connection.query(
        "SELECT checksum, applied_at FROM agboss_migrations WHERE version = ?",
        [laterVersion()],
      );
      expect(rows).toEqual([{ checksum: files[NEWEST]?.checksum, applied_at: null }]);
    } finally {
      await connection.end();
    }
    expect(await tablesOf(url)).not.toContain("agboss_never");
  });

  it("an interrupted migration whose file changed since is not applied again: MySqlMigrationChangedError", async () => {
    const url = await freshDatabase();
    const broken = migrationsFolder({
      [laterFile("fixed_later")]: "CREATE TABLE agboss_x (id INT);\nSELECT no_such_function();\n",
    });
    await rejectionOf(migrateWith({ url }, migrationsIn(broken)));
    const edited = migrationsFolder({
      [laterFile("fixed_later")]: "CREATE TABLE agboss_y (id INT);\n",
    });

    const error = await rejectionOf(migrateWith({ url }, migrationsIn(edited)));

    expect(error).toBeInstanceOf(MySqlMigrationChangedError);
    expect(error).toMatchObject({ version: laterVersion(), migration: "fixed_later" });
    expect(await tablesOf(url)).not.toContain("agboss_y");
  });
});
