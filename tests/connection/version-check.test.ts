import { describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { isSupportedVersion } from "../../src/connection/server-session.js";
import { MySqlUnsupportedVersionError } from "../../src/errors.js";
import { testDatabase } from "../support/database.js";
import { fakeServer } from "../support/fake-server.js";

describe("refuses MariaDB and MySQL < 8.0.22 (agbossjs/mysql#2 AC3)", () => {
  // a migrated database: the start checks the schema after the server (agbossjs/mysql#3)
  const database = testDatabase();

  it.each([
    "10.11.6-MariaDB",
    "5.5.5-10.11.6-MariaDB-1:10.11.6+maria~ubu2204",
    "8.0.21",
    "5.7.44",
    "8.0.21-log",
  ])(
    "refuses %s at start: MySqlUnsupportedVersionError, the pool ended, no session statement sent",
    async (version) => {
      const server = await fakeServer(version);
      try {
        const connection = new MySqlConnection({ url: server.url });
        const failure = await connection.onInit().catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(MySqlUnsupportedVersionError);
        expect((failure as MySqlUnsupportedVersionError).code).toBe("mysql.unsupported-version");
        expect((failure as Error).message).toContain(version);
        expect((failure as Error).message).toContain("8.0.22");
        expect(server.statements.filter((sql) => /^SET /iu.test(sql))).toEqual([]);
        // ended: no statement runs on it any more
        await expect(connection.ping()).rejects.toThrow(/closed/u);
      } finally {
        await server.close();
      }
    },
  );

  it.each(["8.0.22", "8.0.40", "8.4.3", "8.4.13-commercial", "9.1.0"])("accepts %s", (version) => {
    expect(isSupportedVersion(version)).toBe(true);
  });

  it.each(["", "eight", "8.0", "11.4.2-MariaDB", "8.0.22-MariaDB"])("refuses %j", (version) => {
    expect(isSupportedVersion(version)).toBe(false);
  });

  it("starts on the test server (a supported MySQL) and sets its session up", async () => {
    const connection = new MySqlConnection({ url: database.url() });
    await connection.onInit();
    const [row] = (
      await connection.pool.run(
        "SELECT @@transaction_isolation AS isolation, @@time_zone AS zone, @@sql_mode AS mode, @@collation_connection AS collation",
      )
    ).rows as { isolation: string; zone: string; mode: string; collation: string }[];
    expect(row).toEqual({
      isolation: "READ-COMMITTED",
      zone: "+00:00",
      mode: "STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION",
      collation: "utf8mb4_0900_bin",
    });
    await connection.onDestroy();
  });
});
