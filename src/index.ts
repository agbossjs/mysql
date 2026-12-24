/**
 * `@agboss/mysql` (agbossjs/mysql#1, #2): AGBoss's stores on MySQL 8.0.22+ / 8.4 LTS — several
 * application instances, each its own process with no shared disk, share execution trees, leases,
 * budgets, history, rate limits, pauses and checkpoints on one database: a whole application on
 * MySQL alone. Name the database once:
 * `@DatabaseStorage({ driver: MySqlDriver({ url: secret("MYSQL_URL") }) })` (optionally
 * `tablePrefix`, `poolSize`, `schemaSetup` and `timeouts`); its stores are the package's.
 */
export { MySqlConnection } from "./connection/mysql-connection.js";
export { requireMySqlTransaction, type MySqlTransaction } from "./connection/ambient.js";
export { MySqlActors } from "./stores/actors/mysql-actors.js";
export type {
  Answer as MySqlAnswer,
  Parameters as MySqlParameters,
  Session as MySqlSession,
  SessionOptions as MySqlSessionOptions,
} from "./connection/session.js";
export type { MySqlPool, PoolSettings as MySqlPoolSettings } from "./connection/pool.js";
export type { Queryable as MySqlQueryable } from "./connection/query.js";
export { MySqlDriver, type MySqlDriverOptions } from "./driver.js";
export {
  migrateMySql,
  type MigrateMySqlOptions,
  type MySqlAppliedMigration,
  type MySqlMigrationReport,
} from "./migrations/migrate.js";
export {
  DEFAULT_COMMAND_TIMEOUT,
  DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT,
  DEFAULT_POOL_SIZE,
  LONG_COMMAND_TIMEOUT,
  MAX_POOL_SIZE,
  type MySqlConnectionSettings,
} from "./connection/settings.js";
export { DEFAULT_CONNECT_TIMEOUT } from "./connection/pool-options.js";
export { SchemaSetup } from "@agboss/core/stores";
export { MYSQL_DURABLE_STORES, MYSQL_STORES } from "./store-bundles.js";
export {
  MySqlConnectionClosedError,
  MySqlLedgerMarkMissingError,
  MySqlParameterError,
  MySqlSettingsError,
  MySqlUnsupportedVersionError,
  MySqlLiveLeasesError,
  MySqlMigrationChangedError,
  MySqlMigrationIncompleteError,
  MySqlSchemaIncompatibleError,
  MySqlSchemaMissingError,
  MySqlSchemaTooNewError,
  MySqlStopRequiredError,
  SUPPORTED_MYSQL,
  type MySqlLiveLeasesErrorOptions,
  type MySqlMigrationOptions,
  type MySqlSchemaIncompatibleErrorOptions,
  type MySqlSchemaVersions,
  type MySqlLedgerMarkMissingErrorOptions,
  type MySqlSettingsErrorOptions,
  type MySqlStopRequiredErrorOptions,
  type MySqlUnsupportedVersionErrorOptions,
} from "./errors.js";
export { MySqlExecutionStreamRepository } from "./stores/mysql-execution-stream.repository.js";
export { MySqlRootExecutionQueueRepository } from "./stores/mysql-root-execution-queue.repository.js";
export type {
  CodecBlocked,
  RootClaimCodecs,
  RootClaimEligibility,
} from "./stores/root-queue/root-claims.js";
export type { ProbedTree } from "./stores/erasure/holds-data.js";
export { MySqlExecutionLeaseRepository } from "./stores/mysql-execution-lease.repository.js";
// the layers `MySqlExecutionLeaseRepository` is built on (its public type names them)
export { MySqlLeaseMarks } from "./stores/mysql-lease-marks.repository.js";
export { MySqlErasureLeases } from "./stores/mysql-erasure-leases.repository.js";
export { MySqlSteerLeases } from "./stores/mysql-steer-leases.repository.js";
export { MySqlExecutionTreeRepository } from "./stores/mysql-execution-tree.repository.js";
export { MySqlExecutionRecordRepository } from "./stores/mysql-execution-record.repository.js";
export { MySqlPausedExecutionRepository } from "./stores/mysql-paused-execution.repository.js";
export { MySqlPauseQueryRepository } from "./stores/mysql-pause-queries.repository.js";
export { MySqlPausePollRepository } from "./stores/mysql-pause-polls.repository.js";
export { MySqlPausedRunRepository } from "./stores/mysql-paused-runs.repository.js";
export { MySqlChildExecutionQueueRepository } from "./stores/mysql-child-execution-queue.repository.js";
export { MySqlCheckpointSaver } from "./stores/mysql-checkpoint-saver.js";
export { MySqlFencedEffectRepository } from "./stores/mysql-fenced-effect.repository.js";
export { MySqlExecutionAuditLogRepository } from "./stores/mysql-execution-audit-log.repository.js";
export { MySqlCostLedgerRepository } from "./stores/mysql-cost-ledger.repository.js";
export { MySqlExecutionHistoryRepository } from "./stores/mysql-execution-history.repository.js";
export { MySqlRateLimitRepository } from "./stores/mysql-rate-limit.repository.js";
export { MySqlMeshRequestRepository } from "./stores/mysql-mesh-request.repository.js";
export { MySqlOutboundCallRepository } from "./stores/mysql-outbound-call.repository.js";
export { MySqlA2ATaskRepository } from "./stores/mysql-a2a-task.repository.js";
export { MySqlA2ADirectMessageRepository } from "./stores/mysql-a2a-direct-message.repository.js";
