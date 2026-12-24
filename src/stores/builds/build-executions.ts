import type {
  BuildStamp,
  BuildStore,
  ExecutionBuild,
  RestingRootPage,
  StampOutcome,
  StrandedQuery,
} from "@agboss/core";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { lockedOn } from "./build-registration.js";
import { countOfRow, executionOfRow, restingRootOfRow } from "./build-rows.js";

/**
 * The build each root execution rests under (agbossjs/agboss#1465): the stamp is a compare-and-set on the rank (of two
 * builds racing for one execution the lower never replaces the higher), the stranded and resting reads are keyset or
 * grouped over the join with the execution records, and the sweep runs under the application's lock.
 */

/** The row is made by the first stamp; a later one finds it (the insert then changes nothing) and takes its row lock. */
const STAMP_ROW = `INSERT INTO agboss_execution_builds (tenant_id, root_execution_id, application_name,
    started_build_id, started_snapshot_hash, started_build_sequence,
    latest_build_id, latest_snapshot_hash, latest_build_sequence, unattested_reason)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
  ON DUPLICATE KEY UPDATE tenant_id = incoming.tenant_id`;

/** The rank only goes up. */
const RANK_NOT_LOWER = "AND latest_build_sequence <= ?";

const STAMP_MOVE = `UPDATE agboss_execution_builds SET latest_build_id = ?, latest_snapshot_hash = ?, latest_build_sequence = ?
    WHERE tenant_id = ? AND root_execution_id = ? ${RANK_NOT_LOWER}`;

const EXECUTION_OF =
  "SELECT * FROM agboss_execution_builds WHERE tenant_id = ? AND root_execution_id = ?";

const executionBuildOn = async (
  database: Queryable,
  tenantId: string,
  rootExecutionId: string,
): Promise<ExecutionBuild | undefined> => {
  const row = await firstRowOf(database, EXECUTION_OF, [tenantId, rootExecutionId]);
  return row === undefined ? undefined : executionOfRow(row);
};

async function stamped(client: Queryable, stamp: BuildStamp): Promise<StampOutcome> {
  const { build } = stamp;
  await changesOf(client, STAMP_ROW, [
    ...[stamp.tenantId, stamp.rootExecutionId, stamp.application],
    ...[build.buildId, build.snapshotHash, build.buildSequence],
    ...[build.buildId, build.snapshotHash, build.buildSequence, stamp.unattestedReason ?? null],
  ]);
  const moved = await changesOf(client, STAMP_MOVE, [
    ...[build.buildId, build.snapshotHash, build.buildSequence],
    ...[stamp.tenantId, stamp.rootExecutionId, build.buildSequence],
  ]);
  // the row was inserted or kept above: read back, its latest build is the rank that won
  const row = await firstRowOf(client, EXECUTION_OF, [stamp.tenantId, stamp.rootExecutionId]);
  return { isStamped: moved > 0, latest: executionOfRow(row).latest };
}

/** The keyset of a stranded page: `["tenant", "root"]` of the last item of the page before. */
const Keyset = z.tuple([z.string(), z.string()]);

function keysetOf(after: string | undefined): readonly [string, string] | undefined {
  if (after === undefined) return undefined;
  try {
    return Keyset.parse(JSON.parse(after));
  } catch (error) {
    throw new RangeError("the cursor is not one a stranded-roots page gave", { cause: error });
  }
}

/** The condition on a root's latest snapshot: not one of the live ones (all of them when none is live). */
const notLiveOf = (hashes: readonly string[]): string =>
  hashes.length === 0
    ? "TRUE"
    : `b.latest_snapshot_hash NOT IN (${hashes.map(() => "?").join(", ")})`;

const strandedSql = (hashes: readonly string[], isAfter: boolean): string =>
  `SELECT b.tenant_id, b.root_execution_id, b.latest_build_id, b.latest_snapshot_hash, b.latest_build_sequence
  FROM agboss_execution_builds b JOIN agboss_execution_records r
    ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id AND r.status = 'paused'
  WHERE b.application_name = ?
    AND (${notLiveOf(hashes)} OR b.latest_build_sequence > ?)
    ${isAfter ? "AND (b.tenant_id, b.root_execution_id) > (?, ?)" : ""}
  ORDER BY b.tenant_id, b.root_execution_id LIMIT ?`;

async function strandedPage(pool: Queryable, query: StrandedQuery): Promise<RestingRootPage> {
  const after = keysetOf(query.after);
  const hashes = [...query.liveSnapshotHashes];
  const rows = (
    await rowsOf(pool, strandedSql(hashes, after !== undefined), [
      ...[query.application, ...hashes, query.highestLiveSequence],
      ...(after ?? []),
      query.limit + 1,
    ])
  ).map(restingRootOfRow);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > query.limit && last !== undefined
      ? { next: JSON.stringify([last.tenantId, last.rootExecutionId]) }
      : {}),
  };
}

const COUNTS = `SELECT b.latest_snapshot_hash AS snapshot_hash, r.status AS status, COUNT(*) AS count
  FROM agboss_execution_builds b JOIN agboss_execution_records r
    ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id
  WHERE b.application_name = ? AND r.status IN ('paused', 'running')
  GROUP BY b.latest_snapshot_hash, r.status ORDER BY b.latest_snapshot_hash, r.status`;

/**
 * The snapshots nothing names: no instance alive since the instant, no resting (`paused`, `running`) execution's latest
 * build, no queued or running child or root (a build proves itself fit for a waiting root by that snapshot). The application's lock keeps a registration out. Every removal names one snapshot by
 * its whole primary key (agbossjs/mysql#4): the subqueries of a `DELETE` read every row they reach under a shared lock —
 * a child another instance was claiming, an instance's heartbeat, a run's record or stamp, of any application, was
 * waited for. Which snapshots go is read without a lock; each is locked by its key and read again (the subqueries of a
 * locking read take no lock), then deleted by its key.
 */
const UNNAMED = `application_name = ?
  AND snapshot_hash NOT IN (SELECT snapshot_hash FROM agboss_build_instances WHERE application_name = ? AND beat_at >= ?)
  AND snapshot_hash NOT IN (SELECT b.latest_snapshot_hash FROM agboss_execution_builds b JOIN agboss_execution_records r
    ON r.tenant_id = b.tenant_id AND r.run_id = b.root_execution_id
    WHERE b.application_name = ? AND r.status IN ('paused', 'running'))
  AND snapshot_hash NOT IN (SELECT q.snapshot_hash FROM agboss_child_execution_queue q
    WHERE q.snapshot_hash IS NOT NULL AND q.status IN ('queued', 'running'))
  AND snapshot_hash NOT IN (SELECT w.snapshot_hash FROM agboss_root_execution_queue w
    WHERE w.snapshot_hash IS NOT NULL AND w.status IN ('queued', 'running'))`;

const UNNAMED_KEYS = `SELECT snapshot_hash FROM agboss_snapshots WHERE ${UNNAMED} ORDER BY snapshot_hash`;

/** The lock a candidate is held under until the transaction ends; a constant of its own. */
const CANDIDATE_LOCK = "FOR UPDATE";

const LOCK_UNNAMED = `SELECT snapshot_hash FROM agboss_snapshots WHERE snapshot_hash = ? AND ${UNNAMED} ${CANDIDATE_LOCK}`;

const DELETE_SNAPSHOT =
  "DELETE FROM agboss_snapshots WHERE application_name = ? AND snapshot_hash = ?";

const HashRow = z.object({ snapshot_hash: z.string() });

/** The sweep under the application's lock: every candidate locked first, then each deleted; how many went. */
export async function sweptSnapshots(
  client: Queryable,
  application: string,
  since: number,
): Promise<number> {
  await lockedOn(client, application);
  const at = [application, application, since, application];
  const unnamed: string[] = [];
  for (const row of await rowsOf(client, UNNAMED_KEYS, at)) {
    const hash = HashRow.parse(row).snapshot_hash;
    if ((await firstRowOf(client, LOCK_UNNAMED, [hash, ...at])) !== undefined) unnamed.push(hash);
  }
  let removed = 0;
  for (const hash of unnamed)
    removed += await changesOf(client, DELETE_SNAPSHOT, [application, hash]);
  return removed;
}

const FORGET_EXECUTION_BUILD =
  "DELETE FROM agboss_execution_builds WHERE tenant_id = ? AND root_execution_id = ?";

/**
 * Removes the build identity of ended trees (agbossjs/agboss#1661): each by its whole primary key, in one transaction
 * (a `DELETE` by a list of keys is planned as a range that locks rows past its ends). The number removed.
 */
async function forgotten(
  client: Queryable,
  trees: readonly { readonly tenantId: string; readonly rootExecutionId: string }[],
): Promise<number> {
  let removed = 0;
  for (const tree of trees)
    removed += await changesOf(client, FORGET_EXECUTION_BUILD, [
      tree.tenantId,
      tree.rootExecutionId,
    ]);
  return removed;
}

/** The stamps, the resting reads, the sweep and the forgetting. */
export const executionsOf = (
  pool: () => MySqlPool,
): Pick<
  BuildStore,
  | "stampExecution"
  | "executionBuild"
  | "strandedRoots"
  | "restingCounts"
  | "sweepSnapshots"
  | "forgetExecutionBuilds"
> => ({
  stampExecution: (stamp) => pool().inTransaction((client) => stamped(client, stamp)),
  executionBuild: (tenantId, rootExecutionId) =>
    executionBuildOn(pool(), tenantId, rootExecutionId),
  strandedRoots: (query) => strandedPage(pool(), query),
  restingCounts: async (application) =>
    (await rowsOf(pool(), COUNTS, [application])).map(countOfRow),
  sweepSnapshots: (application, since) =>
    pool().inTransaction((client) => sweptSnapshots(client, application, since)),
  forgetExecutionBuilds: (trees) =>
    trees.length === 0
      ? Promise.resolve(0)
      : pool().inTransaction((client) => forgotten(client, trees)),
});
