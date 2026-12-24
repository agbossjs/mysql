import type {
  BuildDrift,
  BuildRef,
  BuildRegistration,
  BuildWorkflowConfig,
  RegisteredBuild,
} from "@agboss/core";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { jsonOf, Whole } from "../rows.js";
import { refOfRow } from "./build-rows.js";

/**
 * Registering a build and moving its rank (agbossjs/agboss#1465, ADR-0043). Both run in one transaction under the
 * application's row of `agboss_build_locks` (the sweep takes it too, released at the transaction's end), so two
 * instances registering at once take two ranks, never one, and a sweep never removes a snapshot a registration is
 * saving. The rank is `MAX + 1` read under that lock; the unique key on `(application_name, build_sequence)` is the
 * backstop. The row is seeded and locked exclusively by one `INSERT … ON DUPLICATE KEY UPDATE`.
 */

/** The lock every rank-changing call and the sweep take, keyed by the application. */
const APPLICATION_LOCK = `INSERT INTO agboss_build_locks (application_name) VALUES (?) AS incoming
  ON DUPLICATE KEY UPDATE application_name = incoming.application_name`;

export const lockedOn = async (database: Queryable, application: string): Promise<void> => {
  await changesOf(database, APPLICATION_LOCK, [application]);
};

/**
 * The same row read shared, for `ensureSnapshot`: calls of it never wait for each other, only for a sweep (or a registration), and
 * a sweep waits for them. No row yet: no sweep has committed for the application, and one that begins later reads the queues later.
 */
const APPLICATION_LOCK_SHARED =
  "SELECT 1 AS one FROM agboss_build_locks WHERE application_name = ? FOR SHARE";

export const BUILD_OF =
  "SELECT build_id, snapshot_hash, build_sequence FROM agboss_builds WHERE application_name = ? AND build_id = ?";

const MaxRow = z.object({ top: Whole });

const maxSequence = async (database: Queryable, application: string): Promise<number> =>
  MaxRow.parse(
    await firstRowOf(
      database,
      "SELECT CAST(COALESCE(MAX(build_sequence), 0) AS SIGNED) AS top FROM agboss_builds WHERE application_name = ?",
      [application],
    ),
  ).top;

/** The JSON path of a key of the workflow-configs object, the key quoted. */
const pathOf = (workflow: string, field: string): string =>
  `$."${workflow.replace(/[\\"]/gu, (char) => `\\${char}`)}".${field}`;

/** Whether another build registered the workflow's version with another config hash. */
async function isDrift(
  database: Queryable,
  registration: BuildRegistration,
  workflow: string,
  config: BuildWorkflowConfig,
): Promise<boolean> {
  const other = await firstRowOf(
    database,
    `SELECT 1 AS one FROM agboss_builds b
     WHERE b.application_name = ? AND b.build_id <> ?
       AND JSON_UNQUOTE(JSON_EXTRACT(b.workflow_configs, ?)) COLLATE utf8mb4_0900_bin = ?
       AND JSON_UNQUOTE(JSON_EXTRACT(b.workflow_configs, ?)) COLLATE utf8mb4_0900_bin <> ? LIMIT 1`,
    [
      ...[registration.application, registration.buildId],
      ...[pathOf(workflow, "version"), config.version],
      ...[pathOf(workflow, "configHash"), config.configHash],
    ],
  );
  return other !== undefined;
}

/** The workflows of the registration whose version another build registered with another config hash. */
async function driftOf(
  database: Queryable,
  registration: BuildRegistration,
): Promise<readonly BuildDrift[]> {
  const drifted: BuildDrift[] = [];
  for (const [workflow, config] of Object.entries(registration.workflowConfigs))
    if (await isDrift(database, registration, workflow, config))
      drifted.push({ workflow, ...config });
  return drifted;
}

/** A snapshot is kept once: a second save of the same hash changes nothing. */
const SNAPSHOT = `INSERT INTO agboss_snapshots (application_name, snapshot_hash, snapshot_format_version, payload_json, created_at)
  VALUES (?, ?, ?, ?, ?) AS incoming ON DUPLICATE KEY UPDATE application_name = incoming.application_name`;

const BUILD = `INSERT INTO agboss_builds (application_name, build_id, snapshot_hash, build_sequence,
    snapshot_format_version, registered_at, workflow_configs)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

/** The snapshot of a build that registered before, as `ensureSnapshot` saves it again. */
export type SnapshotRegistration = Pick<
  BuildRegistration,
  "application" | "snapshotHash" | "snapshotFormatVersion" | "payload"
>;

/** The part of the build store the core calls once a row it queued is committed (agbossjs/agboss#1628). */
export interface SnapshotEnsurer {
  readonly ensureSnapshot: (snapshot: SnapshotRegistration) => Promise<void>;
}

const savedSnapshot = (
  database: Queryable,
  snapshot: SnapshotRegistration,
  now: Date,
): Promise<number> =>
  changesOf(database, SNAPSHOT, [
    ...[snapshot.application, snapshot.snapshotHash, snapshot.snapshotFormatVersion],
    ...[snapshot.payload, now.getTime()],
  ]);

const SNAPSHOT_OF =
  "SELECT 1 AS one FROM agboss_snapshots WHERE application_name = ? AND snapshot_hash = ?";

/**
 * Saves a snapshot a queued row names when it is gone (agbossjs/agboss#1628), moving no rank. Called after that row is committed: a sweep
 * that read the queues before it has ended once the lock is ours, and one that starts later finds the row and keeps the snapshot.
 * It is looked for first, under the lock: the insert alone would lock the snapshot's row, one enqueue after another.
 */
export async function ensureSnapshot(
  database: Queryable,
  snapshot: SnapshotRegistration,
  now: Date,
): Promise<void> {
  const { application, snapshotHash } = snapshot;
  await firstRowOf(database, APPLICATION_LOCK_SHARED, [application]);
  if ((await firstRowOf(database, SNAPSHOT_OF, [application, snapshotHash])) === undefined)
    await savedSnapshot(database, snapshot, now);
}

/** Saves the snapshot once and gives the build its rank; the same build again keeps its rank. */
export async function registerBuild(
  database: Queryable,
  registration: BuildRegistration,
  now: Date,
): Promise<RegisteredBuild> {
  const { application, buildId, snapshotHash } = registration;
  await lockedOn(database, application);
  await savedSnapshot(database, registration, now);
  const known = await firstRowOf(database, BUILD_OF, [application, buildId]);
  if (known !== undefined)
    return { ...refOfRow(known), isNew: false, drift: await driftOf(database, registration) };
  const buildSequence = (await maxSequence(database, application)) + 1;
  await changesOf(database, BUILD, [
    ...[application, buildId, snapshotHash, buildSequence],
    ...[registration.snapshotFormatVersion, now.getTime(), jsonOf(registration.workflowConfigs)],
  ]);
  return {
    ...{ buildId, snapshotHash, buildSequence, isNew: true },
    drift: await driftOf(database, registration),
  };
}

/** A rollback: the build takes `MAX + 1`; `undefined` when it is not registered. */
export async function activateBuild(
  database: Queryable,
  application: string,
  buildId: string,
): Promise<BuildRef | undefined> {
  await lockedOn(database, application);
  const next = (await maxSequence(database, application)) + 1;
  const moved = await changesOf(
    database,
    "UPDATE agboss_builds SET build_sequence = ? WHERE application_name = ? AND build_id = ?",
    [next, application, buildId],
  );
  if (moved === 0) return undefined;
  return refOfRow(await firstRowOf(database, BUILD_OF, [application, buildId]));
}
