import {
  defineStorageDriver,
  StorageRole,
  type DatabaseDriver,
  type DriverTimeouts,
  type ResolvedSettings,
  type SchemaSetup,
  type StorageMigration,
  type StorageMigrationOptions,
  type StorageSchemaReport,
} from "@agboss/core/stores";
import type { EnvRef, SecretRef } from "@agboss/core";
import { MySqlConnection } from "./connection/mysql-connection.js";
import { settingsOfResolved, timeoutSettingsOf } from "./connection/driver-settings.js";
import {
  checkedPoolSizeOf,
  checkedTablePrefixOf,
  checkedTimeoutOf,
} from "./connection/settings.js";
import { migrateMySql } from "./migrations/migrate.js";
import { inspectedSchema } from "./migrations/schema-report.js";
import { MYSQL_STORES } from "./store-bundles.js";
import { MySqlChildExecutionQueueRepository } from "./stores/mysql-child-execution-queue.repository.js";
import { MySqlExecutionLeaseRepository } from "./stores/mysql-execution-lease.repository.js";
import { MySqlRateLimitRepository } from "./stores/mysql-rate-limit.repository.js";

/** `MySqlDriver({ url })` options (agbossjs/mysql#2 spec 1). */
export interface MySqlDriverOptions {
  /** The database: `secret("MYSQL_URL")`, read once when the application starts, never printed. */
  readonly url: SecretRef;
  /**
   * The prefix of the stores' tables (`billing_` → `billing_agboss_execution_leases`): two
   * applications in one database, each under its own. Lowercase letters, digits and `_`, at most 32;
   * a literal, or `env("MYSQL_TABLE_PREFIX")` read once when the application starts. Default none.
   */
  readonly tablePrefix?: string | EnvRef<string>;
  /** The most connections the instance's pool opens (default 10, at most 100). */
  readonly poolSize?: number;
  /** What the start does with the schema (default `SchemaSetup.Check`). */
  readonly schemaSetup?: SchemaSetup;
  /**
   * The time options, in `Milliseconds`: the command timeout and the idle bound of a session
   * (`idleInTransactionTimeout`, the server's `wait_timeout`), each 100 ms to 30 s, default 10 s.
   */
  readonly timeouts?: DriverTimeouts;
}

/**
 * `agboss migrate db` on the driver's settings, as resolved (agbossjs/mysql#3): the database brought
 * to this version under the driver's `tablePrefix`, refusing with `MySqlLiveLeasesError` while a
 * lease is live and a pending step is not online-safe, unless the command says `--allow-live-leases`. The
 * names of the migrations applied (or completed).
 */
export async function migrateWithDriver(
  resolved: ResolvedSettings,
  options: StorageMigrationOptions,
): Promise<StorageMigration> {
  const settings = settingsOfResolved(resolved);
  const report = await migrateMySql({
    url: settings.url,
    ...(settings.tablePrefix === undefined ? {} : { tablePrefix: settings.tablePrefix }),
    allowLiveLeases: options.allowLiveLeases,
    ...(options.onlineOnly === undefined ? {} : { onlineOnly: options.onlineOnly }),
    ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
  });
  return { applied: report.applied.map((migration) => migration.name) };
}

/**
 * `agboss db status` and `agboss db check` on the driver's settings, as resolved (agbossjs/agboss#1624): the schema of
 * the database read without changing it (`inspectedSchema`), under the driver's `tablePrefix`.
 */
export function inspectWithDriver(resolved: ResolvedSettings): Promise<StorageSchemaReport> {
  const settings = settingsOfResolved(resolved);
  return inspectedSchema({ url: settings.url, tablePrefix: settings.tablePrefix });
}

/** The backend the driver names: `mysql`, or `mysql:<prefix>` for a prefix written in the code. */
function backendOf(prefix: string | EnvRef<string> | undefined): string {
  if (prefix === undefined || prefix === "") return "mysql";
  return typeof prefix === "string" ? `mysql:${prefix}` : `mysql:env(${prefix.variable})`;
}

/** What the driver tells of itself: never the URL. */
function describedOf(prefix: string | EnvRef<string> | undefined): string {
  if (prefix === undefined || prefix === "") return "mysql";
  return typeof prefix === "string"
    ? `mysql (tables ${prefix}agboss_*)`
    : `mysql (table prefix from ${prefix.variable})`;
}

/**
 * The database on MySQL 8.0.22+ / 8.4 LTS
 * (`@DatabaseStorage({ driver: MySqlDriver({ url: secret("MYSQL_URL") }) })`): every store of the
 * package on the one pool of the instance — two instances open two pools to one database. A
 * `@ClusterStorage` takes the coordination stores' place; the lease store is the application's
 * durable one, where a cluster's lease keeps its ids and its marks. Options written in the code are
 * checked here (`MySqlSettingsError`); the URL and an `env(…)` prefix when the application starts.
 */
export function MySqlDriver(options: MySqlDriverOptions): DatabaseDriver {
  const { url, tablePrefix, poolSize, schemaSetup, timeouts } = options;
  if (typeof tablePrefix === "string") checkedTablePrefixOf(tablePrefix);
  if (poolSize !== undefined) checkedPoolSizeOf(poolSize);
  checkedTimeoutOf("commandTimeout", timeouts?.commandTimeout);
  checkedTimeoutOf("idleInTransactionTimeout", timeouts?.idleInTransactionTimeout);
  return defineStorageDriver({
    role: StorageRole.Database,
    backend: backendOf(tablePrefix),
    describes: describedOf(tablePrefix),
    settings: {
      kind: "mysql",
      url,
      ...(tablePrefix === undefined ? {} : { tablePrefix }),
      ...(poolSize === undefined ? {} : { poolSize }),
      ...(schemaSetup === undefined ? {} : { schemaSetup }),
      ...timeoutSettingsOf(timeouts),
    },
    providers: [MySqlConnection, ...MYSQL_STORES],
    leaseStore: MySqlExecutionLeaseRepository,
    coordinationStores: [
      MySqlExecutionLeaseRepository,
      MySqlChildExecutionQueueRepository,
      MySqlRateLimitRepository,
    ],
    migrate: migrateWithDriver,
    inspectSchema: inspectWithDriver,
  });
}
