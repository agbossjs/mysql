import { describe, expect, it } from "vitest";
import {
  migrateMySql,
  MySqlMigrationChangedError,
  MySqlSchemaIncompatibleError,
  MySqlSchemaTooNewError,
  MySqlSettingsError,
  MySqlUnsupportedVersionError,
} from "../../src/index.js";
import { migrationsIn, statementsOf } from "../../src/migrations/files.js";
import { lockNameOf } from "../../src/migrations/migration-lock.js";
import { MigrationSession } from "../../src/migrations/migration-session.js";
import { finishMigration, migrateWith } from "../../src/migrations/migrate.js";
import { baselineStatements, serverUrl } from "../support/database.js";
import { fakeServer } from "../support/fake-server.js";
import {
  connectionTo,
  freshDatabase,
  historyRowsOf,
  laterFile,
  laterVersion,
  migrationsFolder,
  NEWEST,
  PACKAGE_APPLIED,
  PACKAGE_HISTORY,
  rejectionOf,
  tablesOf,
  untilNoOtherSession,
  untilWaiting,
} from "../support/migrations.js";

/** One migration run (`migrateWith`) beyond AC1: what it creates, what it refuses, its lock and its session. */

const databaseOf = (url: string): string => new URL(url).pathname.slice(1);
const SECOND_RELEASE = "CREATE TABLE IF NOT EXISTS agboss_second_release (id INT);\n";
const LATER = {
  [laterFile("second_release")]: SECOND_RELEASE,
  [laterFile("third_release", 2)]: "CREATE TABLE IF NOT EXISTS agboss_third_release (id INT);\n",
};

describe("migrateMySql: a run and the next", () => {
  it("M1: the first run applies the package's migrations, a second applies nothing and changes nothing", async () => {
    const url = await freshDatabase();

    const first = await migrateMySql({ url });
    const tables = await tablesOf(url);
    const second = await migrateMySql({ url });

    expect(first).toEqual({
      database: databaseOf(url),
      tablePrefix: "",
      applied: PACKAGE_APPLIED,
      version: NEWEST,
    });
    expect(second).toEqual({ ...first, applied: [] });
    // each run ended its connection
    await untilNoOtherSession(url);
    expect(await tablesOf(url)).toEqual(tables);
    expect(tables).toContain("agboss_migrations");
    expect(tables).toContain("agboss_execution_leases");
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
  });

  it("the history is the package's: version, name, checksum, both times on the database's clock", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    const connection = await connectionTo(url);
    try {
      const [rows] = await connection.query(
        "SELECT version, name, checksum, status, started_at <= applied_at AS ordered, ABS(applied_at - UNIX_TIMESTAMP(SYSDATE(3)) * 1000) < 60000 AS recent FROM agboss_migrations",
      );
      expect(rows).toEqual(
        migrationsIn().map((file) => ({
          version: file.version,
          name: file.name,
          checksum: file.checksum,
          status: "applied",
          ordered: 1,
          recent: 1,
        })),
      );
    } finally {
      await connection.end();
    }
  });

  it("the history table is utf8mb4_0900_bin InnoDB, its columns as the spec has them", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });

    const connection = await connectionTo(url);
    try {
      const [table] = await connection.query(
        "SELECT engine AS engine, table_collation AS collation FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'agboss_migrations'",
      );
      const [columns] = await connection.query(
        "SELECT column_name AS name, column_type AS type, is_nullable AS nullable FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'agboss_migrations' ORDER BY ordinal_position",
      );
      expect(table).toEqual([{ engine: "InnoDB", collation: "utf8mb4_0900_bin" }]);
      expect(columns).toEqual([
        { name: "version", type: "int", nullable: "NO" },
        { name: "name", type: "varchar(255)", nullable: "NO" },
        { name: "checksum", type: "char(64)", nullable: "NO" },
        { name: "status", type: "enum('applying','applied')", nullable: "NO" },
        { name: "started_at", type: "bigint", nullable: "NO" },
        { name: "applied_at", type: "bigint", nullable: "YES" },
      ]);
    } finally {
      await connection.end();
    }
  });

  it("later migrations are applied after the ones already there, in order", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });

    const report = await migrateWith({ url }, migrationsIn(migrationsFolder(LATER)));

    expect(report.applied).toEqual([
      { version: laterVersion(), name: "second_release" },
      { version: laterVersion(2), name: "third_release" },
    ]);
  });
});

describe("migrateMySql: what it refuses", () => {
  it("regression: a migration changed after it was applied fails the run, nothing more applied", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    const changed = migrationsFolder({
      "0001_baseline_0_1_3.sql": "CREATE TABLE agboss_edited (id INT);\n",
      [laterFile("after_it")]: "CREATE TABLE agboss_after_it (id INT);\n",
    });

    const error = await rejectionOf(migrateWith({ url }, migrationsIn(changed)));

    expect(error).toBeInstanceOf(MySqlMigrationChangedError);
    expect(error).toMatchObject({ code: "mysql.migration-changed", version: 1 });
    expect(await tablesOf(url)).not.toContain("agboss_after_it");
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
  });

  it("an applied migration renamed in the package fails the run", async () => {
    const url = await freshDatabase();
    await migrateWith(
      { url },
      migrationsIn(migrationsFolder({ [laterFile("second_release")]: SECOND_RELEASE })),
    );
    const renamed = migrationsFolder({ [laterFile("second")]: SECOND_RELEASE });

    await expect(migrateWith({ url }, migrationsIn(renamed))).rejects.toBeInstanceOf(
      MySqlMigrationChangedError,
    );
  });

  it("the baseline renamed is another release's schema: MySqlSchemaIncompatibleError", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    const renamed = migrationsFolder({
      "0001_baseline_0_1_3.sql": null,
      "0001_baseline_0_1_2.sql": migrationsIn()[0]?.sql ?? "",
    });

    await expect(migrateWith({ url }, migrationsIn(renamed))).rejects.toBeInstanceOf(
      MySqlSchemaIncompatibleError,
    );
  });

  it("a database a newer package migrated: MySqlSchemaTooNewError", async () => {
    const url = await freshDatabase();
    await migrateWith({ url }, migrationsIn(migrationsFolder(LATER)));

    const error = await rejectionOf(migrateMySql({ url }));

    expect(error).toBeInstanceOf(MySqlSchemaTooNewError);
    expect(error).toMatchObject({
      code: "mysql.schema-too-new",
      applied: laterVersion(2),
      expected: NEWEST,
    });
  });

  it("a URL that names no database: MySqlSettingsError, saying so", async () => {
    await expect(migrateMySql({ url: serverUrl() })).rejects.toThrow(MySqlSettingsError);
    await expect(migrateMySql({ url: serverUrl() })).rejects.toThrow(/names no database/u);
  });

  it("a server that is no supported MySQL: MySqlUnsupportedVersionError before any other statement", async () => {
    const server = await fakeServer("8.0.21");
    try {
      await expect(migrateMySql({ url: server.url })).rejects.toBeInstanceOf(
        MySqlUnsupportedVersionError,
      );
      // the driver's own `SET NAMES` of the handshake (a collation id past 255) aside; the fake
      // server keeps the packets' framing bytes before a statement's text
      const sent = server.statements.map((sql) => sql.replace(/^[^A-Z]+/u, ""));
      expect(sent.filter((sql) => !sql.startsWith("SET NAMES"))).toEqual([
        "SELECT VERSION() AS version",
      ]);
    } finally {
      await server.close();
    }
  });

  it("an unreachable database rejects the run", async () => {
    await expect(migrateMySql({ url: "mysql://root:pw@127.0.0.1:1/db" })).rejects.toThrow();
  });

  it("a wrong table prefix: MySqlSettingsError before any connection", async () => {
    await expect(
      migrateMySql({ url: "mysql://root:pw@127.0.0.1:1/db", tablePrefix: "Bad-" }),
    ).rejects.toThrow(MySqlSettingsError);
  });
});

describe("migrateMySql: the lock and the signal", () => {
  it("two prefixes in one database migrate independently: each has its own lock and history", async () => {
    const url = await freshDatabase();
    const holder = await connectionTo(url);
    try {
      await holder.query("SELECT GET_LOCK(?, 0)", [lockNameOf(databaseOf(url), "a_")]);
      // the lock of a_ is held: b_ is not waiting for it
      const report = await migrateMySql({ url, tablePrefix: "b_" });
      expect(report.applied).toHaveLength(NEWEST);
      expect(report.tablePrefix).toBe("b_");
    } finally {
      await holder.end();
    }
    await migrateMySql({ url, tablePrefix: "a_" });

    expect(await historyRowsOf(url, "a_")).toEqual(PACKAGE_HISTORY);
    expect(await historyRowsOf(url, "b_")).toEqual(PACKAGE_HISTORY);
    const tables = await tablesOf(url);
    expect(tables).toContain("a_agboss_execution_leases");
    expect(tables).toContain("b_agboss_execution_leases");
    expect(tables.filter((table) => table.startsWith("agboss_"))).toEqual([]);
  });

  it("a wait that times out is tried again until the lock is free", async () => {
    const url = await freshDatabase();
    const lock = lockNameOf(databaseOf(url), "");
    const [holder, observer] = [await connectionTo(url), await connectionTo(url)];
    try {
      await holder.query("SELECT GET_LOCK(?, 0)", [lock]);
      const run = migrateWith({ url, lockWaitSeconds: 1 }, migrationsIn());
      await untilWaiting(observer, lock, 1);
      // past one whole wait: the run's first GET_LOCK answered 0 and it waits again
      await observer.query("DO SLEEP(1.5)");
      await untilWaiting(observer, lock, 1);
      await holder.query("SELECT RELEASE_LOCK(?)", [lock]);
      expect((await run).applied).toHaveLength(NEWEST);
    } finally {
      await holder.end();
      await observer.end();
    }
  });

  it("a signal aborted while the run waits for the lock stops it, nothing applied", async () => {
    const url = await freshDatabase();
    const lock = lockNameOf(databaseOf(url), "");
    const [holder, observer] = [await connectionTo(url), await connectionTo(url)];
    const controller = new AbortController();
    try {
      await holder.query("SELECT GET_LOCK(?, 0)", [lock]);
      const run = rejectionOf(
        migrateWith({ url, lockWaitSeconds: 1, signal: controller.signal }, migrationsIn()),
      );
      await untilWaiting(observer, lock, 1);
      controller.abort(new Error("the Job was stopped"));
      expect(String(await run)).toContain("the Job was stopped");
      expect(await tablesOf(url)).toEqual([]);
    } finally {
      await holder.end();
      await observer.end();
    }
  });

  it("an aborted signal stops the run before it connects", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stopped"));

    await expect(
      migrateMySql({ url: "mysql://root:pw@127.0.0.1:1/db", signal: controller.signal }),
    ).rejects.toThrow("stopped");
  });

  it("the lock is free after a run that failed under it", async () => {
    const url = await freshDatabase();
    const lock = lockNameOf(databaseOf(url), "");
    await migrateWith({ url }, migrationsIn(migrationsFolder(LATER)));
    await rejectionOf(migrateMySql({ url }));
    // the failed run's connection is ended too
    await untilNoOtherSession(url);

    const connection = await connectionTo(url);
    try {
      const [rows] = await connection.query("SELECT IS_FREE_LOCK(?) AS free", [lock]);
      expect(rows).toEqual([{ free: 1 }]);
    } finally {
      await connection.end();
    }
  });

  it("the lock's name fits MySQL's 64 characters for a 64-character database, and differs by prefix", () => {
    const longest = "d".repeat(64);
    expect(lockNameOf(longest, "p".repeat(32))).toHaveLength(64);
    expect(lockNameOf(longest, "a_")).not.toBe(lockNameOf(longest, "b_"));
    expect(lockNameOf("ab", "c")).not.toBe(lockNameOf("a", "bc"));
    expect(lockNameOf("db", "")).toMatch(/^agboss_migrate_[0-9a-f]{49}$/u);
  });
});

describe("finishMigration: the flip's trailing guard", () => {
  it("flips only the row still applying with the file's checksum", async () => {
    const url = await freshDatabase();
    await migrateMySql({ url });
    const [baseline] = migrationsIn();
    if (baseline === undefined) throw new Error("the package has no migration");
    const session = await MigrationSession.open(url, "");
    try {
      // the row is applied already: a second flip matches nothing
      const refused = await rejectionOf(finishMigration(session, baseline));
      expect(refused).toBeInstanceOf(MySqlMigrationChangedError);
      expect(refused).toMatchObject({ version: 1, migration: "baseline_0_1_3" });
      // applying again, but recorded with another checksum: no flip either
      await session.write(
        "UPDATE agboss_migrations SET status = 'applying', checksum = REPEAT('0', 64) WHERE version = 1",
      );
      await expect(finishMigration(session, baseline)).rejects.toBeInstanceOf(
        MySqlMigrationChangedError,
      );
      await session.write("UPDATE agboss_migrations SET checksum = ? WHERE version = 1", [
        baseline.checksum,
      ]);
      await expect(finishMigration(session, baseline)).resolves.toBeUndefined();
    } finally {
      await session.end();
    }
    expect(await historyRowsOf(url)).toEqual(PACKAGE_HISTORY);
  });
});

describe("statementsOf and the test helper", () => {
  it("baselineStatements is the run's own split: every statement of the file under the prefix", () => {
    const [baseline] = migrationsIn();
    expect(baselineStatements("p_")).toEqual(statementsOf(baseline?.sql ?? "", "p_"));
    expect(baselineStatements("p_").every((statement) => !/\bagboss_/u.test(statement))).toBe(true);
  });
});
