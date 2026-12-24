import { checkedTablePrefixOf } from "../connection/settings.js";
import { MySqlMigrationChangedError } from "../errors.js";
import { DATABASE_MS } from "../stores/store-time.js";
import { migrationsIn, newestVersionOf, statementsOf, type MigrationFile } from "./files.js";
import {
  HISTORY_TABLE,
  historyIfAnyOf,
  historyOf,
  pendingMigrations,
  type RecordedMigration,
} from "./history.js";
import { assertOnlineOnly, stoppingSteps } from "./online-only.js";
import { refuseLiveLeases } from "./live-leases.js";
import { LOCK_WAIT_SECONDS, lockNameOf, underLock } from "./migration-lock.js";
import { MigrationSession } from "./migration-session.js";

/** What `migrateMySql` takes: the database, the table prefix, a signal that stops the run between migrations. */
export interface MigrateMySqlOptions {
  /** `mysql://user:password@host:3306/database`: the database must be named. */
  readonly url: string;
  /** The prefix of the tables to migrate (`MySqlDriver`'s `tablePrefix`); default none. */
  readonly tablePrefix?: string;
  /** Aborted → the run stops before its next migration, or while it waits for the lock. */
  readonly signal?: AbortSignal;
  /**
   * Migrate although an execution lease is live (agbossjs/agboss#1104). Unset → a run that would
   * apply a migration that is not online-safe to a database already migrated refuses
   * (`MySqlLiveLeasesError`): such an upgrade is stop the old instances → migrate → deploy.
   */
  readonly allowLiveLeases?: boolean;
  /**
   * Apply only what the previous build survives (`agboss db migrate --online-only`): a pending migration that is not
   * online-safe on a database migrated before refuses the run (`MySqlStopRequiredError`) before any is applied.
   */
  readonly onlineOnly?: boolean;
  /** Apply nothing — not even the history table: the report's `applied` lists what the run would apply, `dryRun` is `true`. */
  readonly dryRun?: boolean;
}

/** What `migrateWith` takes: `MigrateMySqlOptions` with fields possibly unset by name, and each lock wait's length. */
export interface MigrationRunOptions {
  readonly url: string;
  readonly tablePrefix?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly allowLiveLeases?: boolean | undefined;
  readonly onlineOnly?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  /** Seconds one `GET_LOCK` waits before the signal is looked at again (default `LOCK_WAIT_SECONDS`). */
  readonly lockWaitSeconds?: number | undefined;
}

/** One migration a run applied. */
export interface MySqlAppliedMigration {
  readonly version: number;
  readonly name: string;
}

/** What one run did: a second run on the same database and prefix reports `applied: []`. */
export interface MySqlMigrationReport {
  /** The database migrated (the URL's). */
  readonly database: string;
  /** The table prefix migrated (`""` for none). */
  readonly tablePrefix: string;
  /** The package's migrations this run applied (or completed), in order. */
  readonly applied: readonly MySqlAppliedMigration[];
  /** The newest migration applied to the database now. */
  readonly version: number;
  /** `true` for a dry run: `applied` is what the run would have applied, and nothing was. */
  readonly dryRun?: true;
}

/**
 * Applies this package's migrations (`migrations/NNNN_<name>.sql`) not yet applied to the database
 * under the table prefix, all under one advisory lock (`GET_LOCK` of the run's own connection) — so
 * concurrent runs serialize, and a run after them applies nothing. MySQL commits every DDL statement
 * on its own: each migration's history row is written `applying` before its first statement and
 * flipped to `applied` after its last, and a run finding a row left `applying` (an interrupted run)
 * applies that migration again — its statements are written to rerun — and completes it. An applied
 * or begun migration whose file changed fails the run before anything is applied
 * (`MySqlMigrationChangedError`); a database a newer package migrated fails it too
 * (`MySqlSchemaTooNewError`). The commands `agboss migrate db` and `agboss-mysql migrate` run it.
 */
export function migrateMySql(options: MigrateMySqlOptions): Promise<MySqlMigrationReport> {
  return migrateWith(options, migrationsIn());
}

/** `migrateMySql` with the migrations given (a test's folder). */
export async function migrateWith(
  options: MigrationRunOptions,
  files: readonly MigrationFile[],
): Promise<MySqlMigrationReport> {
  options.signal?.throwIfAborted();
  const prefix = checkedTablePrefixOf(options.tablePrefix);
  const session = await MigrationSession.open(options.url, prefix);
  try {
    const database = await session.database();
    const request = {
      name: lockNameOf(database, prefix),
      waitSeconds: options.lockWaitSeconds ?? LOCK_WAIT_SECONDS,
      signal: options.signal,
    };
    const run = { session, files, prefix, options };
    const applied = await underLock(session, request, () => migrateLocked(run));
    return {
      database,
      tablePrefix: prefix,
      applied,
      version: newestVersionOf(files),
      ...(options.dryRun === true ? { dryRun: true as const } : {}),
    };
  } finally {
    await session.end();
  }
}

/** One run under the lock: its session, the files, the prefix, its options. */
interface MigrationRun {
  readonly session: MigrationSession;
  readonly files: readonly MigrationFile[];
  readonly prefix: string;
  readonly options: MigrationRunOptions;
}

/** The history, and the migrations a run applies: checked against `onlineOnly` before anything is applied. */
async function plannedOf(
  run: MigrationRun,
): Promise<{ history: readonly RecordedMigration[]; pending: readonly MigrationFile[] }> {
  const { session, files, options } = run;
  // a dry run changes nothing, the history table included: a database that has none has applied nothing
  if (options.dryRun !== true) await session.execute(session.prefixed(HISTORY_TABLE));
  const history =
    options.dryRun === true ? await historyIfAnyOf(session) : await historyOf(session);
  const pending = pendingMigrations(files, history);
  if (options.onlineOnly === true) assertOnlineOnly(pending, history);
  return { history, pending };
}

async function migrateLocked(run: MigrationRun): Promise<readonly MySqlAppliedMigration[]> {
  const { session, options } = run;
  options.signal?.throwIfAborted();
  const { history, pending } = await plannedOf(run);
  if (options.dryRun === true) return pending.map(({ version, name }) => ({ version, name }));
  // an upgrade with a step the previous build does not survive: its leases are guarded; an online-safe step waits for none
  if (stoppingSteps(pending, history).length > 0 && options.allowLiveLeases !== true)
    await refuseLiveLeases(session);
  const applied: MySqlAppliedMigration[] = [];
  for (const file of pending) {
    options.signal?.throwIfAborted();
    await applyMigration(run, file, history);
    applied.push({ version: file.version, name: file.name });
  }
  return applied;
}

/** Records a migration as begun: its row `applying`, its start on the database's time. */
export const BEGIN_MIGRATION = `INSERT INTO agboss_migrations (version, name, checksum, status, started_at, applied_at)
  VALUES (?, ?, ?, 'applying', ${DATABASE_MS}, NULL)`;

/**
 * Flips a begun migration to applied — only the row of this file (`checksum`) still `applying`
 * (the trailing guard): a row that is no longer the one this run began matches nothing.
 */
export const FINISH_MIGRATION = `UPDATE agboss_migrations SET status = 'applied', applied_at = ${DATABASE_MS}
  WHERE version = ? AND checksum = ?`;
export const STILL_APPLYING = " AND status = 'applying'";

/**
 * One migration: its row `applying` (written now, or left by an interrupted run), every statement of
 * its file under the prefix, then its row `applied`. A statement that fails leaves the row
 * `applying`: the start refuses (`MySqlMigrationIncompleteError`) until a run completes it.
 */
async function applyMigration(
  run: MigrationRun,
  file: MigrationFile,
  history: readonly RecordedMigration[],
): Promise<void> {
  const { session } = run;
  if (!history.some((done) => done.version === file.version))
    await session.write(BEGIN_MIGRATION, [file.version, file.name, file.checksum]);
  for (const statement of statementsOf(file.sql, run.prefix)) await session.execute(statement);
  await finishMigration(session, file);
}

/** The begun row of `file` flipped to `applied`; a row that is not it any more fails the run. */
export async function finishMigration(
  session: MigrationSession,
  file: MigrationFile,
): Promise<void> {
  const matched = await session.write(FINISH_MIGRATION + STILL_APPLYING, [
    file.version,
    file.checksum,
  ]);
  if (matched !== 1)
    throw new MySqlMigrationChangedError({ version: file.version, migration: file.name });
}
