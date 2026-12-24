import { SchemaSetup } from "@agboss/core/stores";
import { MySqlMigrationIncompleteError, MySqlSchemaMissingError } from "../errors.js";
import { newestVersionOf, type MigrationFile } from "./files.js";
import {
  appliedVersionOf,
  assertHistoryOf,
  assertSameBaseline,
  historyIfAnyOf,
  MigrationStatus,
  pendingMigrations,
  type Statements,
} from "./history.js";
import { DEFAULT_LEASE_WAIT, waitForLeasesToLapse, type LeaseWait } from "./live-leases.js";
import { migrateWith } from "./migrate.js";
import { stoppingSteps } from "./online-only.js";
import { MigrationSession } from "./migration-session.js";

/** What the start-up check is given: the database, its prefix and pool, the setup and the migrations. */
export interface SchemaCheck {
  readonly url: string;
  /** The table prefix the pool works on (checked). */
  readonly tablePrefix: string;
  /** Where the history is read: the pool (its statements' `agboss_` names under the prefix). */
  readonly database: Statements;
  readonly schemaSetup: SchemaSetup;
  readonly files: readonly MigrationFile[];
  /** Migrate over live execution leases (the connection settings' `allowLiveLeases`, agbossjs/agboss#1104). */
  readonly allowLiveLeases?: boolean | undefined;
  /** How long a migrating start waits for leases to lapse (a test's bound; default `DEFAULT_LEASE_WAIT`). */
  readonly leaseWait?: LeaseWait | undefined;
}

/**
 * The start-up check of `MySqlConnection.onInit` (agbossjs/mysql#3): the history against the
 * package's migrations. Another release's baseline → `MySqlSchemaIncompatibleError`; a newer schema →
 * `MySqlSchemaTooNewError` (an application rolled back over a migrated database); a recorded
 * migration whose file changed → `MySqlMigrationChangedError`; all applied → nothing. Otherwise,
 * under `SchemaSetup.MigrateOnStart`, migrated now under the migrations' lock (another instance
 * migrating meanwhile is waited for, and its work found done); under `SchemaSetup.Check` a migration
 * left `applying` (an interrupted run) → `MySqlMigrationIncompleteError`, a missing or older schema →
 * `MySqlSchemaMissingError`, each naming the command that fixes it.
 */
export async function checkSchema(check: SchemaCheck): Promise<void> {
  const { files } = check;
  const history = await historyIfAnyOf(check.database);
  // another release's baseline fails before the versions are compared
  assertSameBaseline(files, history);
  assertHistoryOf(files, history);
  const expected = newestVersionOf(files);
  const applied = appliedVersionOf(history);
  const incomplete = history.find((done) => done.status === MigrationStatus.Applying);
  if (incomplete === undefined && applied === expected) return;
  if (check.schemaSetup !== SchemaSetup.MigrateOnStart) {
    if (incomplete !== undefined)
      throw new MySqlMigrationIncompleteError({
        version: incomplete.version,
        migration: incomplete.name,
      });
    throw new MySqlSchemaMissingError({ applied, expected });
  }
  const allowLiveLeases = check.allowLiveLeases === true;
  // no rolling upgrade across a step that is not online-safe (ADR-0034): with one pending on a migrated
  // database the start waits for live leases to lapse and refuses while one is live; the run checks
  // again under its lock (a lease taken meanwhile fails it too)
  const isStopping = stoppingSteps(pendingMigrations(files, history), history).length > 0;
  if (isStopping && !allowLiveLeases) await leasesLapsed(check);
  await migrateWith({ url: check.url, tablePrefix: check.tablePrefix, allowLiveLeases }, files);
}

/**
 * `waitForLeasesToLapse` on a connection of its own: the pool's sessions bound a statement's run
 * time by the command timeout, which a `SLEEP` of the poll would outlast.
 */
async function leasesLapsed(check: SchemaCheck): Promise<void> {
  const session = await MigrationSession.open(check.url, check.tablePrefix);
  try {
    await waitForLeasesToLapse(session, check.leaseWait ?? DEFAULT_LEASE_WAIT);
  } finally {
    await session.end();
  }
}
