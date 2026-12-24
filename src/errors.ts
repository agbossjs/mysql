import { AGBossError } from "@agboss/core";

/**
 * The errors of `@agboss/mysql`: each an `AGBossError` with a stable `code`, so an operator's
 * start-up script and a test tell them apart. A store's own failure (a lost connection, a
 * constraint) is the driver's error, rethrown as it is, or the core's `StoreError` it is read as
 * (a command timeout, an unknown outcome): the operation rejects, the core's hand-over rules apply.
 */

/** The MySQL versions this package runs on, as an error message names them. */
export const SUPPORTED_MYSQL = "MySQL 8.0.22 or later (8.0.x, 8.4 LTS)";

/** What `MySqlUnsupportedVersionError` was built with. */
export interface MySqlUnsupportedVersionErrorOptions {
  /** The server's `VERSION()`, as it answered. */
  readonly version: string;
}

/**
 * The server is not one this package runs on (agbossjs/mysql#2 AC3): MariaDB (its `VERSION()` says
 * so), or MySQL older than 8.0.22 — `SKIP LOCKED`, `FOR SHARE` and the `READ COMMITTED` behaviour
 * the stores' locking rests on differ there. The application does not start; nothing was written.
 */
export class MySqlUnsupportedVersionError extends AGBossError {
  static override readonly code = "mysql.unsupported-version" as const;
  declare readonly code: typeof MySqlUnsupportedVersionError.code;
  override name = "MySqlUnsupportedVersionError";
  /** The server's `VERSION()`. */
  readonly version: string;

  constructor(options: MySqlUnsupportedVersionErrorOptions) {
    super(
      `the database server is ${options.version}: @agboss/mysql runs on ${SUPPORTED_MYSQL} only — MariaDB, TiDB, Vitess and older MySQL are not supported`,
    );
    this.version = options.version;
  }
}

/** What `MySqlSettingsError` was built with. */
export interface MySqlSettingsErrorOptions {
  /** What is wrong, never the URL or a password. */
  readonly message: string;
}

/**
 * The connection's settings are wrong (a table prefix, a timeout, a pool size out of range, no
 * `@DatabaseStorage` of `MySqlDriver`): refused before any connection is opened.
 */
export class MySqlSettingsError extends AGBossError {
  static override readonly code = "mysql.settings-invalid" as const;
  declare readonly code: typeof MySqlSettingsError.code;
  override name = "MySqlSettingsError";

  constructor(options: MySqlSettingsErrorOptions) {
    super(options.message);
  }
}

/**
 * A statement was given a parameter the stores never bind (an object, an array, `undefined`, a
 * non-finite number): refused before it is sent, so a value is never expanded into SQL text by the
 * driver's escaping. A bug of the package, never of the caller's data.
 */
export class MySqlParameterError extends AGBossError {
  static override readonly code = "mysql.parameter-invalid" as const;
  declare readonly code: typeof MySqlParameterError.code;
  override name = "MySqlParameterError";

  constructor(position: number, kind: string) {
    super(
      `statement parameter ${String(position)} is ${kind}: only text, numbers, booleans, bytes and null are bound`,
    );
  }
}

/** The connection was closed (its application stopped): no statement runs on it any more. */
export class MySqlConnectionClosedError extends AGBossError {
  static override readonly code = "mysql.connection-closed" as const;
  declare readonly code: typeof MySqlConnectionClosedError.code;
  override name = "MySqlConnectionClosedError";

  constructor() {
    super("the MySQL connection is closed: its application stopped");
  }
}

/** What a missing ledger mark takes: only a cause. */
export interface MySqlLedgerMarkMissingErrorOptions {
  readonly cause?: unknown;
}

/**
 * The ledger's pruning mark (agbossjs/agboss#771, the one row of `agboss_cost_entries_pruned` the
 * baseline seeds) is gone — deleted by hand: without it a save cannot tell an entry the ledger
 * pruned from a new one, so it adds nothing and fails. Put the row back with a mark no lower than
 * any prune's cutoff (`now − retention.costLedgerEntries` covers every prune the sweep made).
 */
export class MySqlLedgerMarkMissingError extends AGBossError {
  static override readonly code = "mysql.ledger-mark-missing" as const;
  declare readonly code: typeof MySqlLedgerMarkMissingError.code;
  override name = "MySqlLedgerMarkMissingError";

  constructor(options: MySqlLedgerMarkMissingErrorOptions = {}) {
    super(
      "the ledger's pruning mark is missing (agboss_cost_entries_pruned has no row): nothing was added — insert it with a mark no lower than any prune's cutoff, e.g. INSERT INTO agboss_cost_entries_pruned (id, pruned_before) VALUES (1, <epoch ms>)",
      { cause: options.cause },
    );
  }
}

/** What a schema check found: the newest migration applied, the newest one this package ships. */
export interface MySqlSchemaVersions {
  /** The newest migration applied to the database (0: none, or no history table). */
  readonly applied: number;
  /** The newest migration of this package. */
  readonly expected: number;
  readonly cause?: unknown;
}

/** The commands an operator runs to migrate, as an error message names them. */
export const MIGRATE_COMMAND = "npx agboss-mysql migrate";
export const MIGRATE_DB_COMMAND = "agboss migrate db";

/**
 * The database lacks migrations of this package (none applied, or older ones only) and the start's
 * setup is `SchemaSetup.Check` (the default): the application does not start. Run the migrations
 * (`agboss migrate db`, or `agboss-mysql migrate`, a Kubernetes Job) or give `MySqlDriver`
 * `schemaSetup: SchemaSetup.MigrateOnStart`.
 */
export class MySqlSchemaMissingError extends AGBossError {
  static override readonly code = "mysql.schema-missing" as const;
  declare readonly code: typeof MySqlSchemaMissingError.code;
  override name = "MySqlSchemaMissingError";
  readonly applied: number;
  readonly expected: number;

  constructor(versions: MySqlSchemaVersions) {
    super(
      `the MySQL schema is at migration ${String(versions.applied)}, this package needs ${String(versions.expected)}: run \`${MIGRATE_DB_COMMAND}\` (or \`${MIGRATE_COMMAND}\` with MYSQL_URL set, --table-prefix <p> for the driver's tablePrefix; or give MySqlDriver schemaSetup: SchemaSetup.MigrateOnStart)`,
      { cause: versions.cause },
    );
    this.applied = versions.applied;
    this.expected = versions.expected;
  }
}

/**
 * The database was migrated by a newer version of this package than the one running: an
 * application rolled back over a migrated database. Deploy the newer application again — the
 * migrations are never rolled back.
 */
export class MySqlSchemaTooNewError extends AGBossError {
  static override readonly code = "mysql.schema-too-new" as const;
  declare readonly code: typeof MySqlSchemaTooNewError.code;
  override name = "MySqlSchemaTooNewError";
  readonly applied: number;
  readonly expected: number;

  constructor(versions: MySqlSchemaVersions) {
    super(
      `the MySQL schema is at migration ${String(versions.applied)}, newer than this package's ${String(versions.expected)}: a newer @agboss/mysql migrated it — deploy that version, the migrations are not rolled back`,
      { cause: versions.cause },
    );
    this.applied = versions.applied;
    this.expected = versions.expected;
  }
}

/** What an incompatible schema holds: its first migration's name, and this package's baseline. */
export interface MySqlSchemaIncompatibleErrorOptions {
  readonly found: string;
  readonly expected: string;
  readonly cause?: unknown;
}

/**
 * The database holds the schema of another release of this package: its first migration is not the
 * baseline this package ships (a release of the 0.1 series starts from a clean baseline, with no
 * migration between releases). Nothing was read or written: start on an empty database or prefix.
 */
export class MySqlSchemaIncompatibleError extends AGBossError {
  static override readonly code = "mysql.schema-incompatible" as const;
  declare readonly code: typeof MySqlSchemaIncompatibleError.code;
  override name = "MySqlSchemaIncompatibleError";
  readonly found: string;
  readonly expected: string;

  constructor(options: MySqlSchemaIncompatibleErrorOptions) {
    super(
      `the MySQL schema was created by another release of @agboss/mysql (its first migration is ${options.found}, this package's baseline is ${options.expected}): there is no migration between releases of the 0.1 series — start on an empty database or table prefix`,
      { cause: options.cause },
    );
    this.found = options.found;
    this.expected = options.expected;
  }
}

/** Which migration of the history a refusal names. */
export interface MySqlMigrationOptions {
  readonly version: number;
  /** The migration's name (`<name>` of `NNNN_<name>.sql`). */
  readonly migration: string;
  readonly cause?: unknown;
}

/**
 * A migration of the history (applied, or begun and interrupted) differs from the package's file of
 * that version (its name or its SHA-256): the files were edited after a release. Nothing is applied
 * — restore the file; a change of schema is a new migration.
 */
export class MySqlMigrationChangedError extends AGBossError {
  static override readonly code = "mysql.migration-changed" as const;
  declare readonly code: typeof MySqlMigrationChangedError.code;
  override name = "MySqlMigrationChangedError";
  readonly version: number;
  readonly migration: string;

  constructor(changed: MySqlMigrationOptions) {
    super(
      `migration ${String(changed.version)} (${changed.migration}) was recorded with another name or checksum than this package's file: restore the file — a schema change is a new migration`,
      { cause: changed.cause },
    );
    this.version = changed.version;
    this.migration = changed.migration;
  }
}

/**
 * A migration stands begun and not finished (its history row `applying`): a run was interrupted in
 * the middle of its statements — MySQL commits every DDL statement on its own, so part of them may
 * be applied. The application does not start on a half-made schema. Run the migration again
 * (`agboss migrate db` or `agboss-mysql migrate`): its statements are written to rerun, and the run
 * completes it.
 */
export class MySqlMigrationIncompleteError extends AGBossError {
  static override readonly code = "mysql.migration-incomplete" as const;
  declare readonly code: typeof MySqlMigrationIncompleteError.code;
  override name = "MySqlMigrationIncompleteError";
  readonly version: number;
  readonly migration: string;

  constructor(incomplete: MySqlMigrationOptions) {
    super(
      `migration ${String(incomplete.version)} (${incomplete.migration}) was interrupted before it finished: re-run \`${MIGRATE_DB_COMMAND}\` (or \`${MIGRATE_COMMAND}\`) — it completes the migration`,
      { cause: incomplete.cause },
    );
    this.version = incomplete.version;
    this.migration = incomplete.migration;
  }
}

/** What a live-lease refusal found: how many leases are live, and some of their holders. */
export interface MySqlLiveLeasesErrorOptions {
  /** How many execution leases are live on the database's clock. */
  readonly count: number;
  /** Up to 5 distinct holder instance ids of them, in id order. */
  readonly holders: readonly string[];
  readonly cause?: unknown;
}

/**
 * A migration would be applied while an execution lease is live (not released, finished or
 * superseded, its expiry after the database's time): an instance of the previous version is still
 * running work. A schema upgrade is stop every old instance, then migrate, then deploy
 * (agbossjs/agboss#1104, ADR-0034). Nothing was applied. `allowLiveLeases: true` /
 * `--allow-live-leases` migrates anyway. An idle old instance holds no lease: this check does not see it.
 */
export class MySqlLiveLeasesError extends AGBossError {
  static override readonly code = "mysql.live-leases" as const;
  declare readonly code: typeof MySqlLiveLeasesError.code;
  override name = "MySqlLiveLeasesError";
  readonly count: number;
  readonly holders: readonly string[];

  constructor(options: MySqlLiveLeasesErrorOptions) {
    super(
      `${String(options.count)} live execution lease(s) held by ${options.holders.join(", ")}${options.count > options.holders.length ? " and others" : ""}: an instance of the previous version is still running — stop every old instance, run the migration, then deploy the new version (ADR-0034); to migrate anyway pass allowLiveLeases: true (agboss-mysql migrate --allow-live-leases, agboss migrate db --allow-live-leases; for a start with MigrateOnStart: allowLiveLeases in the connection's settings)`,
      { cause: options.cause },
    );
    this.count = options.count;
    this.holders = options.holders;
  }
}

/** What `MySqlStopRequiredError` was built with. */
export interface MySqlStopRequiredErrorOptions {
  /** The names of the pending migrations that are not online-safe, in order. */
  readonly steps: readonly string[];
}

/**
 * `onlineOnly` (`agboss db migrate --online-only`) found a pending migration the previous build does not survive
 * (agbossjs/agboss#1617, ADR-0034): the instances stop before it is applied. Nothing was applied. A migration says it is
 * safe beside the previous build with the header line `-- agboss:safety online-safe min-reader <n>`; one that says nothing
 * is not.
 */
export class MySqlStopRequiredError extends AGBossError {
  static override readonly code = "mysql.stop-required" as const;
  declare readonly code: typeof MySqlStopRequiredError.code;
  override name = "MySqlStopRequiredError";
  readonly steps: readonly string[];

  constructor(options: MySqlStopRequiredErrorOptions) {
    super(
      `the pending migration(s) ${options.steps.join(", ")} need the instances stopped: roll them out without onlineOnly (--online-only), after the old instances stop`,
    );
    this.steps = options.steps;
  }
}
