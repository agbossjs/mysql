import { SchemaSetup } from "@agboss/core/stores";
import { ZodError } from "zod";
import { describe, expect, it } from "vitest";
import {
  migrateMySql,
  MySqlConnection,
  MySqlMigrationChangedError,
  MySqlMigrationIncompleteError,
  MySqlSchemaIncompatibleError,
  MySqlSchemaMissingError,
  MySqlSchemaTooNewError,
} from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { lockNameOf } from "../../src/migrations/migration-lock.js";
import { MigrationSession } from "../../src/migrations/migration-session.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { checkSchema } from "../../src/migrations/schema-check.js";
import { baselineStatements, onDatabase } from "../support/database.js";
import {
  connectionTo,
  freshDatabase,
  historyRowsOf,
  laterFile,
  laterRow,
  laterVersion,
  migrationsFolder,
  NEWEST,
  PACKAGE_APPLIED,
  PACKAGE_HISTORY,
  rejectionOf,
  tablesOf,
  untilNoOtherSession,
} from "../support/migrations.js";

/**
 * The start-up check (agbossjs/mysql#3 spec, `MySqlConnection.onInit` after the version ping): what it
 * decides from the history, what `SchemaSetup.MigrateOnStart` migrates, and the pool ended when it fails.
 */

const LATER = { [laterFile("later")]: "CREATE TABLE IF NOT EXISTS agboss_later (id INT);\n" };

/** `onInit` of a connection to `url`; its rejection (`undefined` when it started), the connection ended. */
async function startOf(
  url: string,
  settings: { readonly tablePrefix?: string; readonly schemaSetup?: SchemaSetup } = {},
): Promise<unknown> {
  const connection = new MySqlConnection({ url, ...settings });
  const failure = await connection.onInit().then(
    () => undefined,
    (error: unknown) => error,
  );
  if (failure !== undefined) {
    // a failed start ended the pool: nothing runs on it any more
    await expect(connection.ping()).rejects.toThrow(/closed/u);
    return failure;
  }
  await connection.onDestroy();
  return undefined;
}

/** A crash in the middle of the baseline: its row `applying`, its first `count` statements applied. */
async function halfMigrated(url: string, count: number): Promise<void> {
  const [baseline] = migrationsIn();
  const session = await MigrationSession.open(url, "");
  try {
    await session.execute(
      "CREATE TABLE agboss_migrations (version INT NOT NULL PRIMARY KEY, name VARCHAR(255) NOT NULL, checksum CHAR(64) NOT NULL, status ENUM('applying', 'applied') NOT NULL, started_at BIGINT NOT NULL, applied_at BIGINT NULL)",
    );
    await session.write("INSERT INTO agboss_migrations VALUES (1, ?, ?, 'applying', 0, NULL)", [
      baseline?.name ?? "",
      baseline?.checksum ?? "",
    ]);
  } finally {
    await session.end();
  }
  await onDatabase(url, baselineStatements().slice(0, count));
}

describe("MySqlConnection.onInit: the schema", () => {
  it("no history under SchemaSetup.Check (the default): MySqlSchemaMissingError naming the commands", async () => {
    const url = await freshDatabase();

    const failure = await startOf(url);

    expect(failure).toBeInstanceOf(MySqlSchemaMissingError);
    expect(failure).toMatchObject({ code: "mysql.schema-missing", applied: 0, expected: NEWEST });
    expect(String(failure)).toContain("npx agboss-mysql migrate");
    expect(String(failure)).toContain("agboss migrate db");
    expect(await tablesOf(url)).toEqual([]);
  });

  it("a migrated database starts; another prefix's history is not this prefix's", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url, tablePrefix: "a_" });

    expect(await startOf(url, { tablePrefix: "a_" })).toBeUndefined();
    expect(await startOf(url, { tablePrefix: "b_" })).toBeInstanceOf(MySqlSchemaMissingError);
  });

  it("AC1: a baseline interrupted mid-DDL refuses the start, a migrate run completes it, the start passes", async () => {
    const url = await freshDatabase();
    await halfMigrated(url, 5);

    const refused = await startOf(url);
    expect(refused).toBeInstanceOf(MySqlMigrationIncompleteError);
    expect(refused).toMatchObject({ version: 1, migration: "baseline_0_1_3" });

    const report = await migrateMySql({ url });
    expect(report.applied).toEqual(PACKAGE_APPLIED);
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
    expect(await startOf(url)).toBeUndefined();
  });

  it("SchemaSetup.MigrateOnStart completes an interrupted baseline", async () => {
    const url = await freshDatabase();
    await halfMigrated(url, 3);

    expect(await startOf(url, { schemaSetup: SchemaSetup.MigrateOnStart })).toBeUndefined();
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
  });

  it("SchemaSetup.MigrateOnStart: two instances starting at once migrate once, both start", async () => {
    const url = await freshDatabase();

    const failures = await Promise.all(
      [1, 2].map(() =>
        startOf(url, { schemaSetup: SchemaSetup.MigrateOnStart, tablePrefix: "p_" }),
      ),
    );

    expect(failures).toEqual([undefined, undefined]);
    expect(await historyRowsOf(url, "p_")).toEqual(PACKAGE_HISTORY);
  });

  it("a recorded checksum that is not the file's: MySqlMigrationChangedError under either setup", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    await onDatabase(url, ["UPDATE agboss_migrations SET checksum = REPEAT('0', 64)"]);

    for (const schemaSetup of [SchemaSetup.Check, SchemaSetup.MigrateOnStart])
      expect(await startOf(url, { schemaSetup })).toBeInstanceOf(MySqlMigrationChangedError);
  });

  it("another release's baseline at version 1: MySqlSchemaIncompatibleError", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    await onDatabase(url, ["UPDATE agboss_migrations SET name = 'baseline_0_1_2'"]);

    const failure = await startOf(url);
    expect(failure).toBeInstanceOf(MySqlSchemaIncompatibleError);
    expect(failure).toMatchObject({ found: "baseline_0_1_2", expected: "baseline_0_1_3" });
  });

  it("another release's baseline is refused before the versions are compared: newer and another release", async () => {
    const url = await freshDatabase();
    await migrateWith({ url }, migrationsIn(migrationsFolder(LATER)));
    await onDatabase(url, [
      "UPDATE agboss_migrations SET name = 'baseline_0_1_2' WHERE version = 1",
    ]);

    expect(await startOf(url)).toBeInstanceOf(MySqlSchemaIncompatibleError);
  });

  it("a schema a newer package migrated: MySqlSchemaTooNewError under either setup", async () => {
    const url = await freshDatabase();
    await migrateWith({ url }, migrationsIn(migrationsFolder(LATER)));

    for (const schemaSetup of [SchemaSetup.Check, SchemaSetup.MigrateOnStart]) {
      const failure = await startOf(url, { schemaSetup });
      expect(failure).toBeInstanceOf(MySqlSchemaTooNewError);
      expect(failure).toMatchObject({ applied: laterVersion(), expected: NEWEST });
    }
  });

  it("a history that cannot be read is the error, never read as no migrations", async () => {
    const url = await freshDatabase();
    await onDatabase(url, [
      "CREATE TABLE agboss_migrations (version VARCHAR(10), name INT, checksum INT, status INT)",
      "INSERT INTO agboss_migrations VALUES ('x', 1, 1, 1)",
    ]);

    for (const schemaSetup of [SchemaSetup.Check, SchemaSetup.MigrateOnStart])
      expect(await startOf(url, { schemaSetup })).toBeInstanceOf(ZodError);
  });
});

describe("checkSchema: an older schema and the lock", () => {
  const files = () => migrationsIn(migrationsFolder(LATER));

  /** The check against `files()` on a session of the test's own. */
  async function checked(url: string, schemaSetup: SchemaSetup): Promise<void> {
    const session = await MigrationSession.open(url, "");
    try {
      await checkSchema({ url, tablePrefix: "", database: session, schemaSetup, files: files() });
    } finally {
      await session.end();
    }
  }

  it("an older schema: MySqlSchemaMissingError with both versions, nothing migrated", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });

    const failure = await rejectionOf(checked(url, SchemaSetup.Check));

    expect(failure).toBeInstanceOf(MySqlSchemaMissingError);
    expect(failure).toMatchObject({ applied: NEWEST, expected: laterVersion() });
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
  });

  it("MigrateOnStart brings an older schema up and leaves the migration lock free", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });

    await checked(url, SchemaSetup.MigrateOnStart);

    expect(await historyRowsOf(url)).toEqual([...PACKAGE_HISTORY, laterRow("later")]);
    // the lease wait's connection, the run's and the check's own: all ended
    await untilNoOtherSession(url);
    const connection = await connectionTo(url);
    try {
      const lock = lockNameOf(new URL(url).pathname.slice(1), "");
      const [rows] = await connection.query("SELECT IS_FREE_LOCK(?) AS free", [lock]);
      expect(rows).toEqual([{ free: 1 }]);
    } finally {
      await connection.end();
    }
  });

  it("a begun row below an applied one (a history edited by hand) is incomplete, never current", async () => {
    const url = await freshDatabase();
    await migrateWith({ url }, files());
    await onDatabase(url, ["UPDATE agboss_migrations SET status = 'applying' WHERE version = 1"]);

    const failure = await rejectionOf(checked(url, SchemaSetup.Check));

    expect(failure).toBeInstanceOf(MySqlMigrationIncompleteError);
    expect(failure).toMatchObject({ version: 1 });
  });
});
