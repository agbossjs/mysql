import { AllowInProcessState, Injectable, type OnDestroy, type OnInit } from "@agboss/core";
import {
  DATABASE_SETTINGS,
  SchemaSetup,
  type OnAbandon,
  type ResolvedSettings,
} from "@agboss/core/stores";
import { MySqlSettingsError } from "../errors.js";
import { migrationsIn } from "../migrations/files.js";
import { checkSchema } from "../migrations/schema-check.js";
import { requiredTransaction, type MySqlTransaction } from "./ambient.js";
import { settingsOfResolved } from "./driver-settings.js";
import { MySqlPool } from "./pool.js";
import { rowsOf } from "./query.js";
import {
  checkedPoolSizeOf,
  checkedTablePrefixOf,
  checkedTimeoutOf,
  DEFAULT_COMMAND_TIMEOUT,
  DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT,
  type MySqlConnectionSettings,
} from "./settings.js";

/**
 * The settings of a connection: the resolved settings of the application's `@DatabaseStorage` of
 * `MySqlDriver`, else the settings object a script or a test gave. The environment is no source of
 * the connection (agbossjs/agboss#1324).
 */
function settingsOf(
  source: MySqlConnectionSettings | ResolvedSettings | undefined,
): MySqlConnectionSettings {
  if (source === undefined)
    throw new MySqlSettingsError({
      message:
        "the MySQL stores need the application's @DatabaseStorage({ driver: MySqlDriver({ url: secret(…) }) }) — the database they open",
    });
  if ("kind" in source) return settingsOfResolved(source);
  return source;
}

/**
 * The MySQL database of one application instance: one pool (`poolSize` connections, default 10) on
 * the `url` of the application's `@DatabaseStorage({ driver: MySqlDriver({ url }) })`, shared by
 * every MySQL store the application lists — two instances open two pools to one database. Created
 * by the container (`deps: [DATABASE_SETTINGS]`), or by a script or a test from its settings
 * (`new MySqlConnection({ url })`). Every statement runs on the tables of the settings'
 * `tablePrefix`. At `onInit` it checks the server is a MySQL it runs on (8.0.22+, never MariaDB:
 * `MySqlUnsupportedVersionError`) and the schema is this package's, migrated (agbossjs/mysql#3:
 * `MySqlSchemaMissingError`, `MySqlMigrationIncompleteError`, …) and, when a check fails, ends the
 * pool; at `onDestroy`, after its
 * stores, it ends the pool. The DI token a subclass of a MySQL store names in its `deps`; its effect
 * is `writes-db` (agbossjs/agboss#1459), as a repository of the application's own over it.
 */
@AllowInProcessState({
  reason:
    "the connection is a process's own pool, never shared across instances: its state is the pool itself",
})
@Injectable({ deps: [DATABASE_SETTINGS], effect: "writes-db" })
export class MySqlConnection implements OnInit, OnDestroy, OnAbandon {
  /** The instance's pool: every store's statements, every transaction's connection. */
  readonly pool: MySqlPool;
  readonly #settings: MySqlConnectionSettings;

  constructor(source?: MySqlConnectionSettings | ResolvedSettings) {
    // a copy: the caller changing its object later changes nothing the start reads
    const settings = Object.freeze({ ...settingsOf(source) });
    if (settings.url.length === 0)
      throw new MySqlSettingsError({ message: "the connection's url is empty" });
    this.#settings = settings;
    this.pool = new MySqlPool({
      url: settings.url,
      tablePrefix: checkedTablePrefixOf(settings.tablePrefix),
      poolSize: checkedPoolSizeOf(settings.poolSize),
      commandTimeout:
        checkedTimeoutOf("commandTimeout", settings.commandTimeout) ?? DEFAULT_COMMAND_TIMEOUT,
      idleTimeout:
        checkedTimeoutOf("idleInTransactionTimeout", settings.idleInTransactionTimeout) ??
        DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT,
    });
  }

  /**
   * The transaction of the `runOnce` the caller is inside of (agbossjs/agboss#1317c): the effect's
   * business rows are written through it and roll back with it on any uncaught error.
   * `IdempotencyError.OutsideTransaction` outside one.
   */
  requireTransaction(): MySqlTransaction {
    return requiredTransaction(this);
  }

  /** One `SELECT 1` (#300): every MySQL store's `ping()`. Rejects when the database does not answer. */
  async ping(): Promise<void> {
    await this.pool.run("SELECT 1");
  }

  /**
   * The start's check: the server is a MySQL this package runs on (the first connection checks it),
   * then the schema (agbossjs/mysql#3, `checkSchema`: `SchemaSetup.MigrateOnStart` migrates it
   * first); when either fails the pool is ended and the start fails.
   */
  async onInit(): Promise<void> {
    try {
      await this.ping();
      await checkSchema({
        url: this.#settings.url,
        tablePrefix: this.pool.tablePrefix,
        database: { rows: (sql, parameters) => rowsOf(this.pool, sql, parameters) },
        schemaSetup: this.#settings.schemaSetup ?? SchemaSetup.Check,
        files: migrationsIn(),
        allowLiveLeases: this.#settings.allowLiveLeases,
      });
    } catch (error) {
      await this.onDestroy();
      throw error;
    }
  }

  /** Ends the pool when the instance stops (its stores are destroyed first: they depend on it). */
  async onDestroy(): Promise<void> {
    await this.pool.end();
  }

  /** The stop's last resort: the pool is ended without waiting. */
  onAbandon(): void {
    void this.pool.end();
  }
}
