import { env, secret } from "@agboss/core";
import { SchemaSetup, StorageRole, type ResolvedSettings } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import {
  MYSQL_STORES,
  MySqlConnection,
  MySqlDriver,
  MySqlExecutionLeaseRepository,
  MySqlSettingsError,
} from "../../src/index.js";
import { settingsOfResolved } from "../../src/connection/driver-settings.js";
import { checkedTablePrefixOf } from "../../src/connection/settings.js";
import { serverUrl, urlOnDatabase } from "../support/database.js";

const revealing = (value: string) => ({ reveal: () => value, toString: () => "***" });

describe("MySqlDriver (agbossjs/mysql#2 spec 1)", () => {
  it("is the database driver of every store, the lease store durable, the backend named by its prefix", () => {
    const driver = MySqlDriver({ url: secret("MYSQL_URL"), tablePrefix: "billing_" });
    expect(driver.role).toBe(StorageRole.Database);
    expect(driver.backend).toBe("mysql:billing_");
    expect(driver.describes).toBe("mysql (tables billing_agboss_*)");
    expect(driver.providers).toEqual([MySqlConnection, ...MYSQL_STORES]);
    expect(driver.leaseStore).toBe(MySqlExecutionLeaseRepository);
    expect(driver.settings).toMatchObject({ kind: "mysql", tablePrefix: "billing_" });
    expect(MySqlDriver({ url: secret("MYSQL_URL") }).backend).toBe("mysql");
    expect(MySqlDriver({ url: secret("MYSQL_URL"), tablePrefix: env("PREFIX") }).backend).toBe(
      "mysql:env(PREFIX)",
    );
  });

  it.each(["Billing_", "billing-", "a".repeat(33), "x y", "b`"])(
    "refuses the prefix %j",
    (prefix) => {
      expect(() => MySqlDriver({ url: secret("MYSQL_URL"), tablePrefix: prefix })).toThrow(
        MySqlSettingsError,
      );
    },
  );

  it("accepts the empty prefix, digits, _ and 32 characters", () => {
    expect(checkedTablePrefixOf("")).toBe("");
    expect(checkedTablePrefixOf("a".repeat(32))).toBe("a".repeat(32));
    expect(checkedTablePrefixOf("app_2_")).toBe("app_2_");
  });

  it("refuses a pool size or a command timeout out of range", () => {
    expect(() => MySqlDriver({ url: secret("U"), poolSize: 0 })).toThrow(MySqlSettingsError);
    expect(() => MySqlDriver({ url: secret("U"), poolSize: 101 })).toThrow(MySqlSettingsError);
    expect(() =>
      MySqlDriver({ url: secret("U"), timeouts: { commandTimeout: 50 as Milliseconds } }),
    ).toThrow(MySqlSettingsError);
  });

  it("resolves its settings: the revealed url, the prefix, the timeout; a settings object of another driver is refused", () => {
    const resolved: ResolvedSettings = {
      kind: "mysql",
      url: revealing("mysql://u:p@h/db"),
      tablePrefix: "app_",
      poolSize: 3,
      schemaSetup: SchemaSetup.Check,
      commandTimeout: 2000,
    };
    expect(settingsOfResolved(resolved)).toEqual({
      url: "mysql://u:p@h/db",
      tablePrefix: "app_",
      poolSize: 3,
      schemaSetup: SchemaSetup.Check,
      commandTimeout: 2000,
    });
    expect(() => settingsOfResolved({ kind: "postgres" })).toThrow(MySqlSettingsError);
    expect(() => settingsOfResolved({ kind: "mysql", url: revealing("") })).toThrow(
      MySqlSettingsError,
    );
  });

  it("a connection with no settings is refused, naming the driver", () => {
    expect(() => new MySqlConnection()).toThrow(/MySqlDriver/u);
  });

  it("runs every statement on its prefix's tables and binds plain values only", async () => {
    const connection = new MySqlConnection({
      url: urlOnDatabase(serverUrl(), "mysql"),
      tablePrefix: "zz_",
    });
    await expect(connection.pool.run("SELECT * FROM agboss_execution_leases")).rejects.toThrow(
      /zz_agboss_execution_leases/u,
    );
    await expect(connection.pool.run("SELECT ?", [{ a: 1 }])).rejects.toThrow(
      /parameter 1 is object/u,
    );
    await expect(connection.pool.run("SELECT ?", [undefined])).rejects.toThrow(/undefined/u);
    await expect(connection.pool.run("SELECT ?", [new Date()])).rejects.toThrow(/object/u);
    await connection.onDestroy();
  });
});
