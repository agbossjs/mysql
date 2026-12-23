import {
  MigrationSafety,
  type MigrationStepInfo,
  type SchemaRolloutState,
  type StorageSchemaReport,
} from "@agboss/core/stores";
import { z } from "zod";
import { checkedTablePrefixOf } from "../connection/settings.js";
import { MySqlSchemaIncompatibleError, MySqlSchemaTooNewError } from "../errors.js";
import { DATABASE_MS } from "../stores/store-time.js";
import { migrationsIn, newestVersionOf, type MigrationFile } from "./files.js";
import {
  appliedVersionOf,
  assertHistoryOf,
  historyIfAnyOf,
  MigrationStatus,
  type RecordedMigration,
  type Statements,
} from "./history.js";
import { liveLeaseCountOf } from "./live-leases.js";
import { MigrationSession } from "./migration-session.js";
import { stepInfoOf } from "./step-safety.js";

/**
 * What the schema of a MySQL database is, read without changing it (agbossjs/agboss#1624, #1617): `agboss db status` and
 * `agboss db check`. The history (`<prefix>agboss_migrations`) is read against the package's files; nothing is created, not
 * the history table, and a database that has none is `uninitialized`. A migration left `applying` (an interrupted run) is
 * not `incomplete`: the next run completes it, so it is a pending step of its own safety — the core refuses to migrate an
 * `incomplete` schema.
 */

/** How long an instance's liveness row counts as alive: the core's default `deployment.livenessTtl` (150 s). */
export const LIVE_INSTANCE_WINDOW_MS = 150_000;

const CountRow = z.object({ count: z.coerce.number() });

/** The instances whose liveness row beat within the window, workers and `Api` ones alike: any of them runs a build. */
const LIVE_INSTANCES = `SELECT COUNT(*) AS count FROM agboss_build_instances WHERE beat_at > ${DATABASE_MS} - ?`;

interface Standing {
  readonly rollout: SchemaRolloutState;
  readonly applied: readonly MigrationStepInfo[];
  readonly pending: readonly MigrationStepInfo[];
}

/** The rollout of a history against the files: where the database stands, and the steps on either side. */
export function standingOf(
  files: readonly MigrationFile[],
  history: readonly RecordedMigration[],
): Standing {
  const steps = files.map((file) => stepInfoOf(file));
  if (history.length === 0) return { rollout: "uninitialized", applied: [], pending: steps };
  try {
    assertHistoryOf(files, history);
  } catch (error) {
    if (error instanceof MySqlSchemaTooNewError)
      return { rollout: "too-new", applied: [], pending: [] };
    if (error instanceof MySqlSchemaIncompatibleError)
      return { rollout: "incompatible", applied: [], pending: [] };
    throw error;
  }
  const done = new Set(
    history.filter((row) => row.status === MigrationStatus.Applied).map((row) => row.version),
  );
  const pending = steps.filter((step) => !done.has(step.version));
  const applied = steps.filter((step) => done.has(step.version));
  if (pending.length === 0) return { rollout: "current", applied, pending };
  const isOnline = pending.every((step) => step.safety === MigrationSafety.OnlineSafe);
  return { rollout: isOnline ? "online-safe" : "stop-required", applied, pending };
}

/** The live instances: how many liveness rows beat within the window (the table is the baseline's). */
async function liveInstancesOf(database: Statements): Promise<number> {
  const [row] = await database.rows(LIVE_INSTANCES, [LIVE_INSTANCE_WINDOW_MS]);
  return CountRow.parse(row).count;
}

/** The report of the database `session` is on, under the prefix it was opened with. */
export async function schemaReportOf(
  session: MigrationSession,
  files: readonly MigrationFile[],
  tablePrefix: string,
): Promise<StorageSchemaReport> {
  const history = await historyIfAnyOf(session);
  const appliedVersion = appliedVersionOf(history);
  // the lease and instance tables are the baseline's: a database without it has neither
  const isMigrated = appliedVersion > 0;
  return {
    backend: "mysql",
    target: `mysql (database ${await session.database()}${tablePrefix === "" ? "" : `, tables ${tablePrefix}agboss_*`})`,
    baseline: files[0]?.name,
    appliedVersion,
    expectedVersion: newestVersionOf(files),
    ...standingOf(files, history),
    liveLeases: isMigrated ? await liveLeaseCountOf(session) : 0,
    liveInstances: isMigrated ? await liveInstancesOf(session) : 0,
  };
}

/** `schemaReportOf` on a connection of its own to `url`, closed after. */
export async function inspectedSchema(
  options: { readonly url: string; readonly tablePrefix?: string | undefined },
  files: readonly MigrationFile[] = migrationsIn(),
): Promise<StorageSchemaReport> {
  const prefix = checkedTablePrefixOf(options.tablePrefix);
  const session = await MigrationSession.open(options.url, prefix);
  try {
    return await schemaReportOf(session, files, prefix);
  } finally {
    await session.end();
  }
}
