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
