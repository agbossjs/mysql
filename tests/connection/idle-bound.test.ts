import { secret, StatusTrigger, ThreadStatus } from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT,
  MySqlConnection,
  MySqlDriver,
  MySqlSettingsError,
} from "../../src/index.js";
import { settingsOfResolved } from "../../src/connection/driver-settings.js";
import { appendStatus } from "../../src/stores/status-log.js";
import { onDatabase, testDatabase } from "../support/database.js";
import { rawRows } from "../support/history-stores.js";
import { freshDatabase, rejectionOf, untilNoOtherSession } from "../support/migrations.js";

/**
 * The idle bound of a session (agbossjs/mysql#4, a leftover of #3; PostgreSQL's
 * `idle_in_transaction_session_timeout`, agbossjs/agboss#928, #909): MySQL ends a session that sent
 * nothing for `wait_timeout` seconds and rolls its transaction back, so a frozen lease holder's row
 * locks are freed; the driver's `idleInTransactionTimeout` sets it (default 10 s). And the side
 * connection that seeds a tenant's lock row: a pool of one never waits for itself.
 */
const database = testDatabase();

const opened = (settings: Partial<ConstructorParameters<typeof MySqlConnection>[0]> = {}) => {
  const connection = new MySqlConnection({ url: database.url(), poolSize: 2, ...settings });
  afterAll(() => connection.onDestroy());
  return connection;
};

const waitTimeoutOf = async (connection: MySqlConnection): Promise<number> => {
  const { rows } = await connection.pool.run("SELECT @@session.wait_timeout AS idle");
  return Number((rows[0] as { idle: unknown }).idle);
};

describe("the idle bound of a session", () => {
  it("is the server's wait_timeout, whole seconds rounded up; 10 s by default", async () => {
    expect(DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT).toBe(10_000);
    expect(await waitTimeoutOf(opened())).toBe(10);
    expect(await waitTimeoutOf(opened({ idleInTransactionTimeout: 1500 }))).toBe(2);
    expect(await waitTimeoutOf(opened({ idleInTransactionTimeout: 100 }))).toBe(1);
  });

  it("a transaction idle past it is ended by the server: its row lock is freed, its COMMIT's answer lost", async () => {
    await onDatabase(database.url(), [
      "CREATE TABLE idle_rows (id INT PRIMARY KEY)",
      "INSERT INTO idle_rows VALUES (1)",
    ]);
    const holder = opened({ idleInTransactionTimeout: 1000 });
    const other = opened();
    let commit: Promise<unknown> = Promise.resolve();
    const frozen = new Promise<void>((resolve) => {
      commit = rejectionOf(
        holder.pool.inTransaction(async (session) => {
          await session.run("SELECT id FROM idle_rows WHERE id = 1 FOR UPDATE");
          resolve();
          // the holder sends nothing while the server's clock runs past the bound
          await rawRows(database.url(), "DO SLEEP(2.5)");
        }),
      );
    });
    await frozen;
    await rawRows(database.url(), "DO SLEEP(2.5)");

    // the lock is free at once: NOWAIT would fail on a row another transaction holds
    const locked = await other.pool.inTransaction((session) =>
      session.run("SELECT id FROM idle_rows WHERE id = 1 FOR UPDATE NOWAIT"),
    );

    expect(locked.rows).toEqual([{ id: 1 }]);
    expect(await commit).toBeInstanceOf(StoreError.OutcomeUnknown);
  });

  it("the driver checks it (100 ms to 30 s) and resolves it into the connection's settings", () => {
    expect(() =>
      MySqlDriver({ url: secret("U"), timeouts: { idleInTransactionTimeout: 50 as Milliseconds } }),
    ).toThrow(MySqlSettingsError);
    const driver = MySqlDriver({
      url: secret("U"),
      timeouts: { idleInTransactionTimeout: 2000 as Milliseconds },
    });
    expect(driver.settings).toMatchObject({ idleInTransactionTimeout: 2000 });
    expect(MySqlDriver({ url: secret("U") }).settings).not.toHaveProperty(
      "idleInTransactionTimeout",
    );
    const url = { reveal: () => "mysql://u:p@h/db" };
    expect(
      settingsOfResolved({ kind: "mysql", url, idleInTransactionTimeout: 3000 }),
    ).toMatchObject({ idleInTransactionTimeout: 3000 });
    expect(() =>
      settingsOfResolved({ kind: "mysql", url, idleInTransactionTimeout: 31_000 }),
    ).toThrow(MySqlSettingsError);
    expect(
      () => new MySqlConnection({ url: "mysql://u:p@h/db", idleInTransactionTimeout: 0 }),
    ).toThrow(MySqlSettingsError);
  });
});

describe("the side connection that seeds a tenant's lock row", () => {
  it("a pool of one writes the first actor-bearing row of a tenant: the seed never waits for the pool's one connection", async () => {
    const connection = opened({ poolSize: 1 });

    await connection.pool.inTransaction((session) =>
      appendStatus(
        session,
        {
          tenantId: "first-of-its-tenant",
          threadId: "th-1",
          toStatus: ThreadStatus.Paused,
          trigger: StatusTrigger.Pause,
          actor: "emp-1",
        },
        new Date("2026-01-05T09:00:00.000Z"),
      ),
    );

    expect(
      await rawRows(
        database.url(),
        "SELECT tenant_id FROM agboss_actor_locks WHERE tenant_id = 'first-of-its-tenant'",
      ),
    ).toEqual([{ tenant_id: "first-of-its-tenant" }]);
  });

  it("is ended with the pool: no session of either is left on the server", async () => {
    const url = await freshDatabase();
    const connection = new MySqlConnection({ url, poolSize: 1 });
    await connection.pool.run("SELECT 1");
    await connection.pool.seeder.run("SELECT 1");
    await connection.onDestroy();

    await untilNoOtherSession(url);
    await expect(connection.pool.seeder.run("SELECT 1")).rejects.toThrow(/closed/iu);
  });
});
