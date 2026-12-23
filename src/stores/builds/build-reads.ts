import type { BuildBeat, BuildStore } from "@agboss/core";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf } from "../../connection/query.js";
import { BUILD_OF } from "./build-registration.js";
import { listedOfRow, liveOfRow, refOfRow, snapshotOfRow } from "./build-rows.js";

/**
 * The liveness rows, the ranks and the snapshots of the build store (agbossjs/agboss#1465): reads and one upsert. The live
 * builds count only the workers (agbossjs/agboss#1614): an `Api` instance's row keeps its snapshot alive, never a build.
 */

const BEAT = `INSERT INTO agboss_build_instances (application_name, instance_id, build_id, snapshot_hash, beat_at, is_worker)
  VALUES (?, ?, ?, ?, ?, ?) AS incoming
  ON DUPLICATE KEY UPDATE build_id = incoming.build_id, snapshot_hash = incoming.snapshot_hash,
    beat_at = incoming.beat_at, is_worker = incoming.is_worker`;

const LIVE = `SELECT b.build_id, b.snapshot_hash, b.build_sequence, COUNT(*) AS instances
  FROM agboss_build_instances i JOIN agboss_builds b
    ON b.application_name = i.application_name AND b.build_id = i.build_id
  WHERE i.application_name = ? AND i.beat_at >= ? AND i.is_worker = 1
  GROUP BY b.build_id, b.snapshot_hash, b.build_sequence ORDER BY b.build_sequence`;

const SNAPSHOT_COLUMNS = "snapshot_hash, snapshot_format_version, payload_json";

/** The instance's beat, and the builds alive since an instant. */
export const livenessOf = (
  pool: () => MySqlPool,
): Pick<BuildStore, "heartbeatBuild" | "retireInstance" | "liveBuilds"> => ({
  heartbeatBuild: (beat: BuildBeat) =>
    pool().inTransaction(async (client) => {
      const own = await firstRowOf(client, BUILD_OF, [beat.application, beat.buildId]);
      if (own === undefined) throw new Error("a build beats only after it registered");
      await changesOf(client, BEAT, [
        ...[beat.application, beat.instanceId, beat.buildId, beat.snapshotHash, beat.at],
        // an instance that says nothing is a worker (every one was, before #1614)
        beat.isWorker === false ? 0 : 1,
      ]);
      return refOfRow(own).buildSequence;
    }),
  retireInstance: async (application, instanceId) => {
    await changesOf(
      pool(),
      "DELETE FROM agboss_build_instances WHERE application_name = ? AND instance_id = ?",
      [application, instanceId],
    );
  },
  liveBuilds: async (application, since) =>
    (await rowsOf(pool(), LIVE, [application, since])).map(liveOfRow),
});

/** The ranks and the snapshots, read. */
export const readsOf = (
  pool: () => MySqlPool,
): Pick<BuildStore, "listBuilds" | "buildSequenceOf" | "findSnapshot" | "listSnapshots"> => ({
  listBuilds: async (application) =>
    (
      await rowsOf(
        pool(),
        `SELECT build_id, snapshot_hash, build_sequence, registered_at FROM agboss_builds
         WHERE application_name = ? ORDER BY build_sequence`,
        [application],
      )
    ).map(listedOfRow),
  buildSequenceOf: async (application, buildId) => {
    const row = await firstRowOf(pool(), BUILD_OF, [application, buildId]);
    return row === undefined ? undefined : refOfRow(row).buildSequence;
  },
  findSnapshot: async (application, snapshotHash) => {
    const row = await firstRowOf(
      pool(),
      `SELECT ${SNAPSHOT_COLUMNS} FROM agboss_snapshots WHERE application_name = ? AND snapshot_hash = ?`,
      [application, snapshotHash],
    );
    return row === undefined ? undefined : snapshotOfRow(row);
  },
  listSnapshots: async (application) =>
    (
      await rowsOf(
        pool(),
        `SELECT ${SNAPSHOT_COLUMNS} FROM agboss_snapshots WHERE application_name = ? ORDER BY snapshot_hash`,
        [application],
      )
    ).map(snapshotOfRow),
});
