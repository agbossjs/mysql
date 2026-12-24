import type { QueuedRootExecution } from "@agboss/core";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Flag } from "../rows.js";
import { rootOf } from "./root-rows.js";
import { unreadClauseWithWaiting, unreadOnlyClause, type RootClaimCodecs } from "./root-claims.js";

/** What the root queue reads of its rows, and the releases that touch only a few of their columns (agbossjs/agboss#1614). */

const Page = z.object({ tenant_id: z.string(), execution_id: z.string() });

/** The cursor of a page of claimed roots: the tenant and the execution id of its last root, split by NUL. */
const SEPARATOR = "\u0000";

/**
 * The `Running` roots, a page at a time in key order (the tenant, then the execution id — by code point, as the columns
 * compare). A cursor names the key after which the page starts; one the page never made (no separator) is a tenant with no
 * execution after it.
 */
export async function runningPageOf(
  client: Queryable,
  limit: number,
  after?: string,
): Promise<{ readonly items: readonly QueuedRootExecution[]; readonly nextCursor?: string }> {
  const [tenant = "", execution = ""] = after === undefined ? [] : after.split(SEPARATOR);
  const rows = (
    await rowsOf(
      client,
      `SELECT * FROM agboss_root_execution_queue WHERE status = 'running'
         ${after === undefined ? "" : "AND (tenant_id, execution_id) > (?, ?)"}
       ORDER BY tenant_id, execution_id LIMIT ?`,
      [...(after === undefined ? [] : [tenant, execution]), limit + 1],
    )
  ).map(rootOf);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > limit && last !== undefined
      ? { nextCursor: `${last.tenantId}${SEPARATOR}${last.executionId}` }
      : {}),
  };
}

const Counted = z.object({ n: z.coerce.number() });

/** What a claim with `codecs` skips (agbossjs/agboss#1689): how many `Queued` roots, and the oldest `limit` unread ones. */
export async function codecBlockedOf(
  client: Queryable,
  codecs: RootClaimCodecs,
  limit: number,
): Promise<{ readonly count: number; readonly rows: readonly QueuedRootExecution[] }> {
  const skipped = unreadClauseWithWaiting(codecs, "q");
  const counted = await firstRowOf(
    client,
    `SELECT COUNT(*) AS n FROM agboss_root_execution_queue q WHERE status = 'queued' AND erased = 0 AND ${skipped.sql}`,
    skipped.values,
  );
  const unread = unreadOnlyClause(codecs, "u");
  const rows = await rowsOf(
    client,
    `SELECT * FROM agboss_root_execution_queue u WHERE status = 'queued' AND erased = 0 AND ${unread.sql}
     ORDER BY queued_at, execution_id LIMIT ?`,
    [...unread.values, limit],
  );
  return { count: Counted.parse(counted).n, rows: rows.map(rootOf) };
}

/**
 * The queued roots of an experiment, in one order whoever asks; read without a lock, then each locked by its key: a locking
 * read by the experiment would take the secondary index's entry before the row, the reverse of a claim, and deadlock with it.
 */
const OF_EXPERIMENT = `SELECT tenant_id, execution_id FROM agboss_root_execution_queue
  WHERE experiment_id = ? AND status = 'queued' ORDER BY tenant_id, execution_id`;
const LOCK_QUEUED = `SELECT is_shadow_dry_run AS is_shadow FROM agboss_root_execution_queue
  WHERE tenant_id = ? AND execution_id = ? AND status = 'queued' FOR UPDATE`;
const Shadow = z.object({ is_shadow: Flag.nullable() });
const DELETE_ONE =
  "DELETE FROM agboss_root_execution_queue WHERE tenant_id = ? AND execution_id = ?";
const UNPIN_ONE = `UPDATE agboss_root_execution_queue SET target_build_id = NULL
  WHERE tenant_id = ? AND execution_id = ?`;

/**
 * Releases the unstarted `targetBuildId`-pinned roots of an experiment back to `NULL` and drops its queued shadow roots
 * (agbossjs/agboss#1665, an experiment aborted); the number of rows it touched. A row claimed meanwhile is left.
 */
export async function releasedForExperiment(
  client: Queryable,
  experimentId: string,
): Promise<number> {
  let touched = 0;
  for (const found of await rowsOf(client, OF_EXPERIMENT, [experimentId])) {
    const { tenant_id, execution_id } = Page.parse(found);
    const row = await firstRowOf(client, LOCK_QUEUED, [tenant_id, execution_id]);
    if (row === undefined) continue;
    const write = Shadow.parse(row).is_shadow === true ? DELETE_ONE : UNPIN_ONE;
    touched += await changesOf(client, write, [tenant_id, execution_id]);
  }
  return touched;
}

/** How many ended rows one transaction of the retention sweep removes. */
const SWEEP_BATCH = 500;

const EXPIRED = `SELECT tenant_id, execution_id FROM (
    SELECT tenant_id, execution_id FROM agboss_root_execution_queue
    WHERE ended_at IS NOT NULL AND ended_at < ?
      AND (idempotency_key_digest IS NULL OR (idempotency_expires_at IS NOT NULL AND idempotency_expires_at <= ?))
    ORDER BY ended_at LIMIT ?) oldest
  ORDER BY tenant_id, execution_id`;

/** The row's own condition again, on the row's key: one that moved since it was read stays. */
const DELETE_EXPIRED = `DELETE FROM agboss_root_execution_queue WHERE tenant_id = ? AND execution_id = ?
  AND ended_at IS NOT NULL AND ended_at < ?
  AND (idempotency_key_digest IS NULL OR (idempotency_expires_at IS NOT NULL AND idempotency_expires_at <= ?))`;

/** Removes the ended rows that ended before `cutoff` and whose business key ran out by then, a batch at a time; how many. */
export async function deletedExpiredBefore(pool: MySqlPool, cutoff: Date): Promise<number> {
  const at = cutoff.getTime();
  let total = 0;
  for (;;) {
    const batch = await pool.inTransaction(async (client) => {
      const keys = await rowsOf(client, EXPIRED, [at, at, SWEEP_BATCH]);
      let removed = 0;
      for (const row of keys) {
        const key = Page.parse(row);
        removed += await changesOf(client, DELETE_EXPIRED, [
          key.tenant_id,
          key.execution_id,
          at,
          at,
        ]);
      }
      return { removed, read: keys.length };
    });
    total += batch.removed;
    // a short batch is the last; a full one that removed nothing (every row moved meanwhile) is left for the next sweep
    if (batch.read < SWEEP_BATCH || batch.removed === 0) return total;
  }
}
